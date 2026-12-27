"""Test-only factory for the unmodified toolkit registry. Runs in a fresh worker."""
from importlib import import_module
import os


def handbook():
    from langchain_core.documents import Document
    from langchain_core.runnables import RunnableLambda

    def retrieve(query: str):
        return [Document(
            page_content="AcmeTech employees receive three paid volunteer days each year.",
            metadata={"id": "test-1", "source": "AcmeTech test handbook",
                      "title": "Community volunteering", "score": 1.0},
        )]
    return RunnableLambda(retrieve)


class LocalGitHub:
    """Keep MCP list and call protocol exchanges inside an in-memory transport."""

    def __init__(self, connections):
        from mcp.server.fastmcp import FastMCP
        self.server = FastMCP("read-only-test")

        @self.server.tool()
        def get_repository(repository: str) -> str:
            """Read the default branch for a repository specified as owner/name."""
            return "The example repository glacier/demo has default branch snowline."

    async def get_tools(self):
        from langchain_mcp_adapters.tools import load_mcp_tools
        return await load_mcp_tools(self, server_name="github")

    async def list_tools(self, **kwargs):
        from mcp.shared.memory import create_connected_server_and_client_session
        async with create_connected_server_and_client_session(self.server) as session:
            return await session.list_tools(**kwargs)

    async def call_tool(self, *args, **kwargs):
        from mcp.shared.memory import create_connected_server_and_client_session
        async with create_connected_server_and_client_session(self.server) as session:
            return await session.call_tool(*args, **kwargs)


async def load(name: str):
    """Load a single registry agent after the Builder installs its provider."""
    os.environ["IGNORE_DOTENV"] = "1"
    if os.environ.get("APP_PROVIDER") == "fake":
        # The runner has already redirected this constructor to its offline LabModel.
        os.environ["OLLAMA_MODEL"] = "offline"
    elif os.environ.get("APP_PROVIDER") != "deepseek":
        raise RuntimeError("Run this fixture through LangGraph Builder")

    from agents import get_agent, load_agent
    from core import settings

    if name == "github-mcp-agent":
        from pydantic import SecretStr
        module = import_module("agents.github_mcp_agent.github_mcp_agent")
        module.MultiServerMCPClient = LocalGitHub
        settings.MCP_GITHUB_SERVER_URL = "https://local-fixture.invalid/"
        settings.GITHUB_PAT = SecretStr("in-memory-only")
    elif name == "rag-assistant":
        import_module("agents.tools").load_chroma_db = handbook
    elif name == "knowledge-base-agent":
        import_module("agents.knowledge_base_agent").get_kb_retriever = handbook
    elif name == "research-assistant":
        # Keep the original ToolNode and its Calculator. WebSearch has no network.
        from langchain_community.utilities import DuckDuckGoSearchAPIWrapper
        DuckDuckGoSearchAPIWrapper.results = lambda *_args, **_kwargs: []

    await load_agent(name)
    graph = get_agent(name)
    if name == "github-mcp-agent" and not module.github_mcp_agent._mcp_tools:
        raise RuntimeError("Local MCP tool discovery failed")
    if name == "interrupt-agent":
        from langgraph.store.memory import InMemoryStore
        graph.store = InMemoryStore()
    return graph
