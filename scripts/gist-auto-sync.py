#!/usr/bin/env python3
"""Publish enabled Sub-Store artifacts after saved configuration changes.

Reads the existing store; never edits subscription/collection membership. Runtime
quota counters, caches and artifact timestamps cannot trigger publication loops.
Credentials stay in the existing Docker environment and a private local config.
"""
import argparse
import copy
import hashlib
import fcntl
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.parse

import requests
import yaml


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(',', ':')).encode()).hexdigest()


def revision(store):
    config = {key: copy.deepcopy(store.get(key, [])) for key in
              ('subs', 'collections', 'files', 'artifacts', 'rules', 'modules')}
    for collection in config['collections']:
        collection.pop('subUserinfo', None)  # Computed by the flow operator on downloads.
    for artifact in config['artifacts']:
        for key in ('updated', 'url'):
            artifact.pop(key, None)  # Written by a successful publication.
    config['settings'] = store.get('settings', {})
    return digest(config)


def schedule(store, state, now):
    """Record a new desired revision, retaining failed work across restarts."""
    rev = revision(store)
    names = {a['name'] for a in store.get('artifacts', []) if a.get('sync')}
    pending = state.setdefault('pending', {})
    if state.get('desired_revision') != rev:
        state['desired_revision'] = rev
        for name in names:
            pending[name] = {'revision': rev, 'attempts': 0, 'next_attempt': now + 2}
    for name in list(pending):
        if name not in names:
            del pending[name]
    return rev


def schedule_overdue(store, state, now):
    # Native hourly uploads can fail without changing any configuration. Do not
    # wait for another edit to repair an overdue publication; native successes
    # postpone this check and therefore do not cause duplicate normal uploads.
    for artifact in store.get('artifacts', []):
        name = artifact['name']
        if not artifact.get('sync') or name in state.get('pending', {}):
            continue
        observed = max(float(artifact.get('updated') or 0) / 1000,
                       state.get('verified', {}).get(name, {}).get('verified_at', 0))
        if now - observed > 3660:
            state.setdefault('pending', {})[name] = {
                'revision': state['desired_revision'], 'attempts': 0,
                'next_attempt': now + 2, 'reason': 'hourly_publication_overdue'}


def process_jobs(state, publish, now):
    for name, job in list(state.get('pending', {}).items()):
        if job['next_attempt'] > now:
            continue
        try:
            publish(name, job['revision'])
        except Exception as exc:
            job['attempts'] += 1
            job['next_attempt'] = time.time() + min(300, 10 * 2 ** min(job['attempts'] - 1, 5))
            job['last_error'] = type(exc).__name__  # Never retain request URLs or credentials.
            print(f'RETRY {name} attempt={job["attempts"]} category={type(exc).__name__}', flush=True)
        else:
            state.setdefault('verified', {})[name] = {
                'revision': job['revision'], 'verified_at': time.time()}
            del state['pending'][name]
            print(f'VERIFIED {name} revision={job["revision"][:12]}', flush=True)


def save(path, state):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix('.tmp')
    with temporary.open('w') as stream:
        os.chmod(temporary, 0o600)
        json.dump(state, stream, ensure_ascii=False, indent=2)
        stream.write('\n')
    temporary.replace(path)


def inspect_output(text, expected_type):
    cfg = yaml.safe_load(text)
    if not isinstance(cfg, dict) or not cfg.get('proxies'):
        raise ValueError('Empty artifact')
    names = [p['name'] for p in cfg['proxies']]
    if len(names) != len(set(names)):
        raise ValueError('Duplicate nodes')
    if expected_type != 'file':
        return cfg, None, None
    # All currently enabled artifacts are complete Mihomo files with common metadata.
    lines = text.splitlines()
    if len(lines) < 2 or not lines[0].startswith('# subscription-userinfo: ') or not lines[1].startswith('# subscription-flow-status: '):
        raise ValueError('Missing complete flow metadata')
    header = lines[0].split(': ', 1)[1]
    fields = dict(part.strip().split('=', 1) for part in header.split(';'))
    status = json.loads(lines[1].split(': ', 1)[1])
    if not status.get('complete') or int(fields['total']) <= 0:
        raise ValueError('Incomplete flow metadata')
    return cfg, fields, status


class Publisher:
    def __init__(self, config, store_path):
        self.config = config
        self.store_path = store_path
        self.session = requests.Session()
        self.session.trust_env = False
        self.session.headers['User-Agent'] = 'FlClash/0.8'
        self.refresh_backend()

    def refresh_backend(self):
        info = json.loads(subprocess.check_output(['docker', 'inspect', self.config.get('container', 'sub-store')], timeout=20))[0]
        env = dict(item.split('=', 1) for item in info['Config']['Env'] if '=' in item)
        self.base = self.config.get('backend_origin', 'http://127.0.0.1:3001') + env['SUB_STORE_FRONTEND_BACKEND_PATH']

    def get(self, url, **kwargs):
        response = self.session.get(url, timeout=90, **kwargs)
        response.raise_for_status()
        return response

    def api(self, path):
        result = self.get(self.base + path).json()
        if result.get('status') != 'success':
            raise ValueError('Backend operation failed')
        return result.get('data')

    def __call__(self, name, desired):
        self.refresh_backend()
        store = json.loads(self.store_path.read_text())
        if revision(store) != desired:
            raise ValueError('Configuration changed before publication')
        artifact = next(a for a in store['artifacts'] if a['name'] == name)
        kind = artifact['type']
        if kind == 'file':
            path = '/api/file/' + urllib.parse.quote(artifact['source'], safe='')
        elif kind in ('collection', 'subscription'):
            path = '/download/' + kind + '/' + urllib.parse.quote(artifact['source'], safe='')
        else:
            raise ValueError('Unsupported artifact type')
        ordinary = self.get(self.base + path, params={'target': artifact.get('platform', 'ClashMeta')})
        local_cfg, local_flow, local_status = inspect_output(ordinary.text, kind)
        self.api('/api/sync/artifact/' + urllib.parse.quote(name, safe=''))
        artifact = self.api('/api/artifact/' + urllib.parse.quote(name, safe=''))
        published = self.get(artifact['url'], params={'_verify': time.time_ns()})
        remote_cfg, remote_flow, remote_status = inspect_output(published.text, kind)
        if digest(local_cfg) != digest(remote_cfg):
            raise ValueError('Published configuration differs from ordinary output')
        if kind == 'file':
            # Used counters can advance between reads; membership, capacity and expiry must agree.
            if any(local_flow.get(k) != remote_flow.get(k) for k in ('total', 'expire')):
                raise ValueError('Published quota differs')
            if {s['name'] for s in local_status['sources']} != {s['name'] for s in remote_status['sources']}:
                raise ValueError('Published quota membership differs')
        parent = self.config.get('worker_parent')
        if parent:
            url = parent.rstrip('/') + '/' + urllib.parse.quote(name, safe='')
            worker = self.get(url)
            head = self.session.head(url, timeout=90)
            head.raise_for_status()
            if worker.text != published.text or head.content:
                raise ValueError('Final entry differs from Gist')
            if kind == 'file':
                header = published.text.splitlines()[0].split(': ', 1)[1]
                if worker.headers.get('subscription-userinfo') != header or head.headers.get('subscription-userinfo') != header:
                    raise ValueError('Final flow headers differ')
        if revision(json.loads(self.store_path.read_text())) != desired:
            raise ValueError('Configuration changed during publication')


def run(config_path, once=False):
    config = json.loads(config_path.read_text())
    store_path = Path(config['store_path'])
    state_path = Path(config['state_path'])
    state_path.parent.mkdir(parents=True, exist_ok=True)
    lock = state_path.with_suffix('.lock').open('a')
    os.chmod(lock.name, 0o600)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    state = json.loads(state_path.read_text()) if state_path.exists() else {'schema': 1}
    publisher = Publisher(config, store_path)
    last_stat = None
    while True:
        try:
            before_state = digest(state)
            stat = store_path.stat()
            signature = (stat.st_mtime_ns, stat.st_size)
            if signature != last_stat:
                store = json.loads(store_path.read_text())
                schedule(store, state, time.time())
                last_stat = signature
            schedule_overdue(store, state, time.time())
            if once:
                for job in state.get('pending', {}).values():
                    job['next_attempt'] = 0
            process_jobs(state, publisher, time.time())
            if digest(state) != before_state or not state_path.exists():
                save(state_path, state)
        except Exception as exc:
            print(f'WATCH RETRY category={type(exc).__name__}', flush=True)
            if once:
                raise
        if once:
            return 1 if state.get('pending') else 0
        time.sleep(2)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True)
    parser.add_argument('--once', action='store_true')
    args = parser.parse_args()
    raise SystemExit(run(args.config, args.once))
