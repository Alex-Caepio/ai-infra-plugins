"""Verify native checkpoints with a real PostgreSQL server and killed worker."""
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile

BINARY = Path(sys.argv[1]).resolve()
ENV = {**os.environ, 'AI_INFRA_LAB_PYTHON': sys.executable}


def command(root, operation, request=None, *flags):
    p = subprocess.run([BINARY, operation, '--project', root, *flags],
                       input=json.dumps(request) if request is not None else None,
                       text=True, capture_output=True, timeout=40, env=ENV)
    if p.returncode:
        raise RuntimeError(p.stderr)
    return json.loads(p.stdout)


def worker(workspace, root, options):
    p = subprocess.Popen([BINARY,'application-durable-live','--project',root,'--cancel-stdin'],
                         stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                         text=True,start_new_session=True,env=ENV)
    p.stdin.write(json.dumps({**options,'workspace':str(workspace)})+'\n')
    p.stdin.flush()
    return p


def watch(workspace, root, run_id, after=0):
    p = subprocess.Popen([BINARY, 'application-db', '--project', workspace],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, env=ENV)
    p.stdin.write(json.dumps(dict(action='watch', project=str(root), run_id=run_id, after=after)))
    p.stdin.close()
    return p


def pages(p):
    result = [json.loads(line) for line in p.stdout]
    assert p.wait(timeout=5) == 0, p.stderr.read()
    return result


def finish(p):
    try:
        events=[json.loads(line) for line in p.stdout]
        if p.wait(timeout=30):
            raise RuntimeError(p.stderr.read())
        assert events[-1]['type']=='result',events[-1]
        return events[-1]['data']
    finally:
        p.stdin.close()
        if p.poll() is None:
            os.killpg(p.pid,signal.SIGKILL)
            p.wait()


def options(root,entry,run_id):
    data=command(root,'project-inspect',None,'--backend','ast','--json')
    return dict(mode='lab',graph_id='native-test',revision=data['revision'],entry=entry,factory=False,
                factory_args=[],factory_kwargs={},input_kind='json',input={'count':0},environment='lab',
                run_id=run_id,trusted=True)


def main():
    with tempfile.TemporaryDirectory() as temp:
        workspace=Path(temp)
        root=workspace/'app';root.mkdir()
        (root/'nodes.py').write_text('''import asyncio
from langgraph.types import interrupt
def first(state):
    return {'count': 1}
async def second(state):
    await asyncio.sleep(2)
    return {'count': state['count']+1}
def approve(state):
    return {'approved': interrupt({'count':state['count']})}
''')
        (root/'graph.py').write_text('''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from nodes import first, second, approve
class State(TypedDict, total=False):
    count: int
    approved: bool
b=StateGraph(State)
b.add_node(first); b.add_node(second); b.add_node(approve)
b.add_edge(START,'first'); b.add_edge('first','second'); b.add_edge('second','approve'); b.add_edge('approve',END)
graph=b.compile()
''')
        def db(action, **fields):
            return command(workspace,'application-db',dict(action=action,project=str(root),**fields))
        req=options(root,'graph:graph','durable-graph')
        assert db('submit',request=req)['status']=='queued'
        # A watcher must neither claim a job nor wait for completion to flush.
        with watch(workspace, root, req['run_id']) as live:
            assert select.select([live.stdout], [], [], 5)[0], 'No initial watch page'
            initial = json.loads(live.stdout.readline())
            assert initial == db('events', run_id=req['run_id'])
            assert initial['events'] == [] and initial['run']['status']=='queued'
            assert db('pause', run_id=req['run_id'])['status']=='paused'
            assert pages(live) == [db('events', run_id=req['run_id'])]
        assert db('resume', run_id=req['run_id'])['status']=='queued'
        for project, cursor in [(workspace, 0), (root, -1), (root, 2**63)]:
            with watch(workspace, project, req['run_id'], cursor) as bad:
                assert bad.stdout.read() == '' and bad.wait(timeout=5) != 0
        # Same request is idempotent and a simultaneous worker cannot claim it.
        assert db('submit',request=req)['attempt']==0
        p=worker(workspace,root,req)
        try:
            for line in p.stdout:
                event=json.loads(line)
                if event['type']=='node_start' and event['node']=='second':break
            else:raise AssertionError('Second task did not start')
            duplicate=finish(worker(workspace,root,req))
            assert duplicate['status']=='skipped',duplicate
            os.killpg(p.pid,signal.SIGKILL)
            p.wait(timeout=10)
        finally:
            if p.poll() is None:os.killpg(p.pid,signal.SIGKILL);p.wait()
            p.stdin.close()
        assert db('list')['runs'][0]['status']=='running'
        recovered=finish(worker(workspace,root,req))
        assert recovered['status']=='waiting' and recovered['state']['count']==2
        history=db('events',run_id=req['run_id'],after=0)
        assert history['run']['attempt']==2 and len(history['run']['pending'])==1
        events=[r['event'] for r in history['events']]
        assert len([e for e in events if e['type']=='node_start' and e['node']=='first'])==1
        assert any(e['type']=='checkpoint' and e.get('checkpoint_id') for e in events)
        assert finish(worker(workspace,root,req))['status']=='skipped'  # never auto-vote
        ident=history['run']['pending'][0]
        assert db('resume',run_id=req['run_id'],interrupt_id=ident,value=True)['status']=='queued'
        with watch(workspace, root, req['run_id'], history['cursor']) as live:
            first = json.loads(live.stdout.readline())
            assert first['cursor'] == history['cursor'] and not first['events']
            final=finish(worker(workspace,root,req))
            resumed=pages(live)
        assert final['status']=='completed' and final['state']=={'count':2,'approved':True}
        again=db('events',run_id=req['run_id'],after=history['cursor'])
        assert again['run']['attempt']==3 and again['events'][-1]['event']['data']['state']['approved'] is True
        assert resumed[-1]['run']==again['run'] and not resumed[-1]['more']
        assert any(p['run']['status']=='running' for p in resumed)
        assert [event for page in resumed for event in page['events']]==again['events']
        # A finished branch's pending write survives a crash during its sibling.
        (root/'parallel.py').write_text("""from typing import TypedDict, Annotated
from operator import add
import asyncio
from langgraph.graph import StateGraph, START, END
class State(TypedDict, total=False):
    reviews: Annotated[list[str], add]
    answer: str
    left_nonce: str
def left(state):
    from uuid import uuid4
    return {'reviews':['left'],'left_nonce':str(uuid4())}
async def right(state):
    await asyncio.sleep(4)
    return {'reviews':['right']}
def join(state): return {'answer':','.join(sorted(state['reviews']))}
b=StateGraph(State)
b.add_node(left); b.add_node(right); b.add_node(join)
b.add_edge(START,'left'); b.add_edge(START,'right'); b.add_edge(['left','right'],'join'); b.add_edge('join',END)
graph=b.compile()
""")
        parallel=options(root,'parallel:graph','durable-parallel');parallel['input']={'reviews':[]}
        db('submit',request=parallel)
        p=worker(workspace,root,parallel)
        try:
            for line in p.stdout:
                event=json.loads(line)
                if event['type']=='node_end' and event['node']=='left':
                    task=event['task_id'];break
            else:raise AssertionError('Left parallel task did not finish')
            # Wait for the actual pending write in PostgreSQL, not just its trace.
            import hashlib
            import time
            from psycopg import Connection, sql
            schema='lgb_native_'+hashlib.sha256(f'{os.getuid()}:{workspace}'.encode()).hexdigest()[:32]
            url=ENV.get('AI_INFRA_APPLICATION_DATABASE_URL') or ENV['AGENT_DATABASE_URL']
            with Connection.connect(url,autocommit=True) as conn:
                query=sql.SQL("SELECT count(*) FROM {}.checkpoint_writes WHERE thread_id=%s AND task_id=%s AND channel='reviews'").format(sql.Identifier(schema))
                deadline=time.monotonic()+3
                while not conn.execute(query,(parallel['run_id'],task)).fetchone()[0]:
                    assert time.monotonic()<deadline,'Pending reducer write was not committed'
                    time.sleep(.05)
            os.killpg(p.pid,signal.SIGKILL);p.wait(timeout=10)
        finally:
            if p.poll() is None:os.killpg(p.pid,signal.SIGKILL);p.wait()
            p.stdin.close()
        parallel_result=finish(worker(workspace,root,parallel))
        assert sorted(parallel_result['state']['reviews'])==['left','right']
        assert parallel_result['state']['answer']=='left,right'
        parallel_history=db('events',run_id=parallel['run_id'],after=0)
        left_ends=[r['event'] for r in parallel_history['events'] if r['event']['type']=='node_end' and r['event'].get('node')=='left']
        assert len(left_ends)==2 and left_ends[-1].get('cached') is True
        assert left_ends[0]['task_id']==left_ends[1]['task_id']
        assert parallel_result['state']['left_nonce']==left_ends[0]['update']['left_nonce']
        # RunnableSequence stages use the same PostgreSQL mechanism.
        (root/'chain.py').write_text('from langchain_core.runnables import RunnableLambda\nchain=RunnableLambda(lambda x:x+1)|RunnableLambda(lambda x:x*2)\n')
        chain=options(root,'chain:chain','durable-chain');chain['input']=2
        assert db('submit',request=chain)['status']=='queued'
        result=finish(worker(workspace,root,chain))
        assert result['output']==6 and result['state']['value']==6
        # Pause a queued job and resume it without injecting its input twice.
        paused={**chain,'run_id':'paused-chain'}
        db('submit',request=paused)
        assert db('pause',run_id=paused['run_id'])['status']=='paused'
        assert finish(worker(workspace,root,paused))['status']=='skipped'
        assert db('resume',run_id=paused['run_id'])['status']=='queued'
        assert finish(worker(workspace,root,paused))['output']==6
        print('Native PostgreSQL: idempotent submission, exclusive claim, SIGKILL recovery, human decision, parallel pending writes, Runnable stages, pause, streamed pages and history OK')


if __name__=='__main__':
    main()
