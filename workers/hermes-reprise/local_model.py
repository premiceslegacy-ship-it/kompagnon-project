"""Start a private, disposable llama.cpp server only for this batch."""
from contextlib import contextmanager
import json
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import time
from urllib.error import URLError
from urllib.request import build_opener, ProxyHandler, Request


@contextmanager
def local_model(weights, folder):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    key = secrets.token_urlsafe(32)
    keyfile = Path(folder) / 'inference.key'
    keyfile.write_text(key, encoding='ascii')
    endpoint = f'http://127.0.0.1:{port}/v1'
    model = 'atelier-reprise'
    executable = shutil.which('llama-server')
    if not executable:
        raise RuntimeError('llama-server unavailable')
    args = [executable, '--model', weights, '--alias', model, '--host', '127.0.0.1',
            '--port', str(port), '--api-key-file', str(keyfile), '--offline', '--no-webui',
            '--no-slots', '--log-disable', '--no-cache-prompt', '--cache-ram', '0',
            '--no-warmup', '--no-repack', '-b', '256', '-ub', '128',
            '--parallel', '1', '--ctx-size', '16384', '--no-context-shift', '--reasoning', 'off',
            '--chat-template-kwargs', '{"enable_thinking":false}', '--threads', '4']
    env = {'HOME':str(folder), 'TMPDIR':str(folder), 'PATH':'/usr/bin:/bin'}
    with subprocess.Popen(args, cwd=folder, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
        try:
            request = Request(endpoint+'/models', headers={'Authorization':'Bearer '+key})
            http = build_opener(ProxyHandler({}))
            deadline = time.monotonic() + 55
            while proc.poll() is None and time.monotonic() < deadline:
                try:
                    with http.open(request,timeout=2) as response:
                        if any(m['id']==model for m in json.load(response)['data']):
                            break
                except (URLError, TimeoutError):
                    pass
                time.sleep(0.35)
            else:
                raise RuntimeError('Model unavailable')
            keyfile.unlink()
            yield {'model_url':endpoint, 'model_key':key, 'model':model}
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
