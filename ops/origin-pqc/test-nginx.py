"""Exercise both Nginx profiles and a two-hop reverse proxy on loopback."""
import os
import re
import secrets
import socket
import subprocess
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path


HERE = Path(__file__).resolve().parent
NODE = os.environ.get('NODE_BIN', 'node')
OPENSSL = os.environ.get('OPENSSL_BIN', 'openssl')
NGINX = os.environ.get('NGINX_BIN', 'nginx')
GROUP = 'X25519MLKEM768'


def probe(port, mode, ca, origin_port):
    return subprocess.run(
        [NODE, HERE / 'verify-route.js', mode, f'https://localhost:{port}', str(origin_port)],
        env={**os.environ, 'NODE_EXTRA_CA_CERTS': str(ca)},
        capture_output=True, text=True, timeout=16, check=False)


def check_http(port, name, group, version, expected, ca, host=None):
    nonce = secrets.token_hex(16)
    request = (f'HEAD /.well-known/rai-transport?nonce={nonce} HTTP/1.1\r\n'
               f'Host: {host or name}\r\nConnection: close\r\n\r\n')
    result = subprocess.run(
        [OPENSSL, 's_client', '-brief', '-ign_eof', '-verify_return_error',
         '-CAfile', ca, '-verify_hostname', name, '-servername', name,
         '-connect', f'127.0.0.1:{port}', version, '-groups', group],
        input=request, capture_output=True, text=True, timeout=8, check=False)
    if expected == 'alert':
        if 'HTTP/' in result.stdout or not any(alert in result.stderr.lower() for alert in
                                               ('alert handshake failure', 'alert protocol version')):
            raise RuntimeError(f'Expected a TLS refusal: {result.stdout} {result.stderr}')
    elif expected == GROUP:
        if not re.search(r'^X-RAI-Origin-Group: (?:X25519MLKEM768|0x11ec)$', result.stdout, re.I | re.M):
            raise RuntimeError(f'Expected hybrid origin key exchange: {result.stdout} {result.stderr}')
    elif expected not in result.stdout:
        raise RuntimeError(f'Expected {expected}: {result.stdout} {result.stderr}')


def main():
    with tempfile.TemporaryDirectory(prefix='rai-nginx-pq-') as folder:
        root = Path(folder)
        ca, key = root / 'cert.pem', root / 'key.pem'
        subprocess.run([OPENSSL, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                        '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:strict.rai.test',
                        '-keyout', key, '-out', ca], check=True, capture_output=True)
        with ExitStack() as ports:
            def reserve_port():
                listener = ports.enter_context(socket.socket())
                listener.bind(('127.0.0.1', 0))
                return listener.getsockname()[1]

            origin, strict_origin, edge, classical_edge = (reserve_port() for _ in range(4))
            servers = []
            for name, profile in [('localhost', 'hybrid-preferred'), ('strict.rai.test', 'hybrid-required')]:
                dedicated = f'listen 127.0.0.1:{strict_origin} ssl default_server;' if name == 'strict.rai.test' else ''
                servers.append(f'''
                    server {{ listen 127.0.0.1:{origin} ssl; {dedicated} server_name {name};
                        include "{HERE}/{profile}.conf";
                        include "{HERE}/transport-check.conf";
                    }}''')
            # Each synthetic edge terminates its own HTTPS connection. Only one uses hybrid upstream TLS.
            for port, group, upstream in [(edge, GROUP, 'strict.rai.test'), (classical_edge, 'X25519', 'localhost')]:
                upstream_port = strict_origin if group == GROUP else origin
                servers.append(f'''
                    server {{ listen 127.0.0.1:{port} ssl; server_name localhost;
                        include "{HERE}/hybrid-required.conf";
                        location / {{
                            proxy_pass https://127.0.0.1:{upstream_port};
                            proxy_set_header Host {upstream}; proxy_ssl_name {upstream};
                            proxy_ssl_server_name on; proxy_ssl_verify on; proxy_ssl_trusted_certificate "{ca}";
                            proxy_ssl_protocols TLSv1.3; proxy_ssl_conf_command Groups {group};
                            proxy_ssl_session_reuse off;
                            add_header CF-Ray 0123456789abcdef-TST;
                        }}
                    }}''')
            conf = root / 'nginx.conf'
            conf.write_text(f'''daemon off; master_process off; error_log stderr warn; pid "{root}/nginx.pid";
                events {{ worker_connections 32; }}
                http {{ access_log off; ssl_certificate "{ca}"; ssl_certificate_key "{key}";
                    client_body_temp_path "{root}/body"; proxy_temp_path "{root}/proxy";
                    fastcgi_temp_path "{root}/fastcgi"; uwsgi_temp_path "{root}/uwsgi";
                    scgi_temp_path "{root}/scgi";
                    {''.join(servers)}
                }}''', encoding='utf-8')
            command = [NGINX, '-p', folder, '-c', str(conf)]
            subprocess.run(command + ['-t'], check=True)
        with subprocess.Popen(command) as nginx:
            try:
                for _ in range(100):
                    if nginx.poll() is not None:
                        raise RuntimeError('Test Nginx exited during startup')
                    try:
                        with socket.create_connection(('127.0.0.1', origin), timeout=0.1):
                            break
                    except OSError:
                        time.sleep(0.03)
                for port, mode, dest in [(origin, '--direct', origin), (edge, '--cloudflare', strict_origin)]:
                    result = probe(port, mode, ca, dest)
                    if result.returncode:
                        raise RuntimeError(result.stderr)
                    print(result.stdout.strip())
                mismatch = probe(classical_edge, '--cloudflare', ca, origin)
                if mismatch.returncode == 0 or 'Unexpected origin key exchange group' not in mismatch.stderr:
                    raise RuntimeError(f'Failed to detect classical upstream TLS: {mismatch.stderr}')
                check_http(origin, 'localhost', 'X25519', '-tls1_3', ' 204 ', ca)
                check_http(origin, 'localhost', 'P-256', '-tls1_2', ' 204 ', ca)
                check_http(origin, 'localhost', 'X25519:' + GROUP, '-tls1_3', GROUP, ca)
                check_http(strict_origin, 'strict.rai.test', GROUP, '-tls1_3', ' 204 ', ca)
                for group, version in [('X25519', '-tls1_3'), ('P-256', '-tls1_3'), ('P-256', '-tls1_2')]:
                    check_http(strict_origin, 'strict.rai.test', group, version, 'alert', ca)
                check_http(origin, 'localhost', 'X25519', '-tls1_3', ' 421 ', ca, host='strict.rai.test')
                print('PASS: TLS preference, strict SNI, shared listener and both proxy hops')
            finally:
                nginx.terminate()
                nginx.wait(timeout=5)


if __name__ == '__main__':
    main()
