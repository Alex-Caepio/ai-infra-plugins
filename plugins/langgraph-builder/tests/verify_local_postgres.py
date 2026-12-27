"""Verify managed PostgreSQL provisioning without a connection string."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.parse import parse_qs, urlparse

BINARY=Path(sys.argv[1]).resolve()


def main():
    with tempfile.TemporaryDirectory(prefix='managed-postgres-') as temporary:
        root=Path(temporary)
        workspace=root/'workspace';workspace.mkdir()
        # A long state path also exercises the private short-socket fallback.
        state=root/('state directory '+('x'*75))
        env={**os.environ,'XDG_STATE_HOME':str(state),'HOME':str(root),
             'AI_INFRA_ROOT':str(workspace),'AI_INFRA_RESTRICT_ROOT':'1',
             'AI_INFRA_LAB_PYTHON':sys.executable}
        env.pop('AGENT_DATABASE_URL',None);env.pop('AI_INFRA_APPLICATION_DATABASE_URL',None)
        def cli(action):
            result=subprocess.run([BINARY,'application-postgres','--project',workspace,action],env=env,
                                  text=True,capture_output=True,timeout=85)
            if result.returncode:raise RuntimeError(result.stderr)
            return json.loads(result.stdout)
        def sql(url,query):
            return subprocess.check_output(['psql','-X','--no-password','-At','--dbname',url,'--command',query],text=True,timeout=10).strip()
        socket=None
        try:
            info=cli('--status')
            assert info['available'] and not info['exists']
            with ThreadPoolExecutor(2) as pool:
                first,second=list(pool.map(cli,['--ensure','--ensure']))
            assert first==second and first['database']=='langgraph_builder'
            url=first['url'];socket=Path(parse_qs(urlparse(url).query)['host'][0])
            assert socket.stat().st_mode & 0o077 == 0
            assert sql(url,"SELECT current_setting('listen_addresses') = '' AND current_setting('unix_socket_permissions') = '0700'")=='t'
            assert sql(url,"SELECT bool_and(auth_method='peer') FROM pg_hba_file_rules WHERE type='local'")=='t'
            sql(url,'CREATE TABLE managed_smoke (value int); INSERT INTO managed_smoke VALUES (42)')
            # First-use Workbench requests and its scheduler initialize the
            # same schema concurrently. Concurrent index migrations must finish.
            concurrent_env={**env,'AI_INFRA_APPLICATION_DATABASE_URL':url}
            def initialize(_):
                output=subprocess.check_output([BINARY,'application-db','--project',workspace],env=concurrent_env,text=True,timeout=40,
                                               input=json.dumps({'action':'list','project':str(workspace)}))
                return json.loads(output)
            with ThreadPoolExecutor(4) as pool:
                assert list(pool.map(initialize,range(4)))==[{'runs':[]}]*4
            assert cli('--stop')['stopped']
            # Direct application-db does not receive a PostgreSQL connection URL.
            result=subprocess.check_output([BINARY,'application-db','--project',workspace],env=env,text=True,timeout=85,
                                           input=json.dumps({'action':'list','project':str(workspace)}))
            assert json.loads(result)=={'runs':[]}
            assert cli('--ensure')==first
            assert sql(url,'SELECT value FROM managed_smoke')=='42'
            print('Managed PostgreSQL: zero-config, concurrent provisioning, peer auth, private Unix socket, persisted restart OK')
        finally:
            cli('--stop')
            if socket and not socket.is_relative_to(root):
                socket.rmdir()


if __name__=='__main__':
    main()
