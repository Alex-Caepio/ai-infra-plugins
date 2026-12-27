import json
import unittest
from importlib.util import find_spec
from unittest.mock import patch

import httpx

SERVER = all(find_spec(name) for name in ("fastapi", "psycopg", "langgraph.checkpoint.postgres"))
if SERVER:
    from agent.api import Conflict, NotFound, create_app
    from agent.runtime import TEMPLATE

TOKEN = "a" * 32
KEYS = json.dumps({"alice": TOKEN, "bob": "b" * 32})
PATH = "/threads/t1"


@unittest.skipUnless(SERVER, "Install the server extra to test HTTP endpoints")
class ApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        with patch.dict("os.environ", AGENT_API_KEYS=KEYS):
            app = create_app()
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
            headers={"Authorization": f"Bearer {TOKEN}"},
        )
        self.addAsyncCleanup(self.client.aclose)
        self.connect = self.enterContext(patch("agent.api.connect"))
        self.db = self.connect.return_value.__aenter__.return_value
        self.submit = self.enterContext(patch("agent.api.submit", return_value={"status": "queued"}))
        self.status = self.enterContext(patch("agent.api.status", return_value={"status": "waiting"}))

    def test_invalid_key_map_refuses_startup(self):
        duplicated = '{"a":"' + TOKEN + '","a":"' + "b" * 32 + '"}'
        for raw in ("", "{}", "[]", '{"alice":"weak"}', json.dumps({"a": TOKEN, "b": TOKEN}),
                    json.dumps({"../a": TOKEN}), duplicated):
            with patch.dict("os.environ", AGENT_API_KEYS=raw), self.assertRaises(ValueError) as err:
                create_app()
            self.assertNotIn(TOKEN, str(err.exception))

    async def test_invalid_credentials_do_not_access_queue(self):
        self.client.headers.clear()
        for value in (None, "Basic " + TOKEN, "Bearer wrong", "Bearer " + TOKEN + "a"):
            headers = {} if value is None else {"Authorization": value}
            response = await self.client.get(PATH, headers=headers)
            self.assertEqual(response.status_code, 401)
            self.assertNotIn(TOKEN, response.text)
        duplicate = [("Authorization", "Bearer " + TOKEN)] * 2
        response = await self.client.get(PATH, headers=duplicate)
        self.assertEqual(response.status_code, 401)
        self.connect.assert_not_called()

    async def test_owner_from_token_and_event_payload(self):
        for action, payload in (
            ("start", {"question": "Hello"}),
            ("resume", {"decision": "approve", "revision": 2, "interrupt_id": "id-2"}),
            ("recover", {}),
        ):
            response = await self.client.post(f"{PATH}/{action}", json={"event_id": "e1", **payload})
            self.assertEqual(response.status_code, 202)
            self.assertEqual(response.json(), {"status": "queued"})
            self.submit.assert_awaited_with(self.db, "alice", "t1", "e1", action, payload)
        response = await self.client.get(PATH, headers={"Authorization": "Bearer " + "b" * 32})
        self.assertEqual(response.json(), {"status": "waiting"})
        self.status.assert_awaited_once_with(self.db, "bob", "t1")

    async def test_initial_question_approval(self):
        body = {"event_id": "e", "decision": "approve", "revision": 0, "interrupt_id": "branch-1"}
        response = await self.client.post(f"{PATH}/resume", json=body)
        self.assertEqual(response.status_code, 202 if TEMPLATE == "flow" else 422)

    async def test_flow_edits_and_revision_requests(self):
        for fields in (
            {"decision": "approve", "edited_text": "  Новая версия\n"},
            {"decision": "revise", "comment": "Укажите время работы"},
            {"decision": "revise", "edited_text": "А" * 65536, "comment": "Б" * 2000},
        ):
            payload = {"revision": 1, "interrupt_id": "branch-1", **fields}
            result = await self.client.post(PATH + "/resume", json={"event_id": "e", **payload})
            if TEMPLATE == "flow":
                self.assertEqual(result.status_code, 202)
                self.submit.assert_awaited_with(self.db, "alice", "t1", "e", "resume", payload)
            else:
                self.assertEqual(result.status_code, 422)
                self.connect.assert_not_called()

    async def test_invalid_review_does_not_access_queue(self):
        body = {"event_id": "e", "interrupt_id": "branch-1", "revision": 1}
        for fields in (
            {"decision": "revise"},
            {"decision": "approve", "comment": "private"},
            {"decision": "reject", "comment": "private"},
            {"decision": "reject", "edited_text": "private"},
            {"decision": "revise", "comment": "private", "edited_text": " "},
            *({"decision": "revise", "comment": value}
              for value in (None, 42, "", " \n ", "private\x00", "x" * 2001)),
            *({"decision": "approve", "edited_text": value}
              for value in (None, True, "", " \n ", "private\x00", "x" * 65537)),
        ):
            result = await self.client.post(PATH + "/resume", json={**body, **fields})
            self.assertEqual(result.status_code, 422)
            self.assertNotIn("private", result.text)
        self.connect.assert_not_called()

    async def test_strict_input_and_redacted_errors(self):
        start = {"event_id": "e", "question": "private"}
        resume = {"event_id": "e", "decision": "reject", "revision": 1, "interrupt_id": "i"}
        for endpoint, body in (
            ("/threads/-invalid/start", start),
            (PATH + "/start", {**start, "event_id": "../private"}),
            (PATH + "/start", {**start, "owner": "bob"}),
            (PATH + "/start", {**start, "question": "  "}),
            (PATH + "/start", {**start, "question": "private\x00"}),
            (PATH + "/start", {**start, "question": "private" * 5000}),
            (PATH + "/resume", {**resume, "revision": True}),
            (PATH + "/resume", {**resume, "revision": -1}),
            (PATH + "/resume", {**resume, "revision": "1"}),
            (PATH + "/resume", {**resume, "decision": "private"}),
            (PATH + "/recover", start),
        ):
            response = await self.client.post(endpoint, json=body)
            self.assertEqual(response.status_code, 422)
            self.assertNotIn("private", response.text)
        self.connect.assert_not_called()

    async def test_redact_storage_errors(self):
        for error, code in ((NotFound, 404), (Conflict, 409), (ConnectionError, 503)):
            self.status.side_effect = error("private")
            response = await self.client.get(PATH)
            self.assertEqual(response.status_code, code)
            self.assertNotIn("private", response.text)
