#!/usr/bin/env python3
"""Run serve.py on a free port with a disposable files folder and check its saves routes."""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

SERVE = Path(__file__).with_name('serve.py')


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class SavesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        root = Path(cls.temp.name)
        (root / 'site').mkdir()
        (root / 'site' / 'index.html').write_text('<!doctype html>')
        for name in ('disc.iso', 'tu8', 'key'):
            (root / name).write_bytes(b'')
        cls.files = root / 'files'
        cls.port = free_port()
        env = {k: v for k, v in os.environ.items() if k != 'GTA4_WEB_LAN'}
        env.update(GTA4_WEB_FILES=str(cls.files), GTA4_PS5_DIR=str(root / 'ps5'))
        cls.server = subprocess.Popen(
            [sys.executable, '-I', str(SERVE), str(root / 'site'), str(root / 'disc.iso'), str(root / 'tu8'),
             str(root / 'key'), str(cls.port)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            with socket.socket() as s:
                if s.connect_ex(('127.0.0.1', cls.port)) == 0:
                    return
            time.sleep(0.05)
        raise RuntimeError('serve.py did not start')

    @classmethod
    def tearDownClass(cls):
        cls.server.terminate()
        cls.server.wait()
        cls.temp.cleanup()

    def request(self, method, path, data=None):
        req = urllib.request.Request(f'http://127.0.0.1:{self.port}{path}', data=data, method=method)
        try:
            with urllib.request.urlopen(req) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as e:
            e.close()
            return e.code, b''

    def test_put_list_get_delete(self):
        self.assertEqual(self.request('PUT', '/host/file/saves/A/profile/SGTA4%2001', b'\x01\x02')[0], 204)
        self.assertEqual((self.files / 'saves' / 'A' / 'profile' / 'SGTA4 01').read_bytes(), b'\x01\x02')
        self.assertEqual(self.request('GET', '/host/list/saves'), (200, b'2\tA/profile/SGTA4 01\n'))
        self.assertEqual(self.request('GET', '/host/file/saves/A/profile/SGTA4%2001'), (200, b'\x01\x02'))
        self.assertEqual(self.request('PUT', '/host/file/saves/A/profile/SGTA4%2001', b'\x03')[0], 204)
        self.assertEqual(self.request('GET', '/host/file/saves/A/profile/SGTA4%2001'), (200, b'\x03'))
        self.assertEqual(self.request('DELETE', '/host/file/saves/A/profile/SGTA4%2001')[0], 204)
        self.assertFalse((self.files / 'saves' / 'A').exists())  # (empty folders go too)
        self.assertEqual(self.request('GET', '/host/list/saves'), (200, b'\n'))

    def test_empty_save(self):
        self.assertEqual(self.request('PUT', '/host/file/saves/empty', b'')[0], 204)
        self.assertEqual(self.request('GET', '/host/file/saves/empty'), (200, b''))
        self.request('DELETE', '/host/file/saves/empty')

    def test_backups_are_not_listed(self):
        self.assertEqual(self.request('PUT', '/host/file/saves/.from-browser/B/x', b'old')[0], 204)
        self.assertEqual((self.files / 'saves' / '.from-browser' / 'B' / 'x').read_bytes(), b'old')
        self.assertNotIn(b'from-browser', self.request('GET', '/host/list/saves')[1])

    def test_paths_stay_in_the_saves_folder(self):
        for path in ('/host/file/saves/../outside', '/host/file/saves/%2E%2E/outside', '/host/file/saves/',
                     '/host/file/install/x', '/host/file/saves/..%2F..%2Foutside'):
            with self.subTest(path=path):
                self.assertEqual(self.request('PUT', path, b'x')[0], 400)
                self.assertEqual(self.request('DELETE', path)[0], 400)
        self.assertFalse((self.files / 'outside').exists())
        self.assertFalse((self.files.parent / 'outside').exists())

    def test_other_hosts_and_bad_lengths_are_refused(self):
        # (a page elsewhere whose name was rebound to 127.0.0.1, and a broken header)
        for method, data in (('PUT', b'x'), ('DELETE', None), ('GET', None)):
            req = urllib.request.Request(f'http://127.0.0.1:{self.port}/host/file/saves/evil', data=data,
                                         method=method, headers={'Host': f'attacker.example:{self.port}'})
            with self.subTest(method=method), self.assertRaises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(req)
            caught.exception.close()
            self.assertIn(caught.exception.code, (403, 404))
        req = urllib.request.Request(f'http://127.0.0.1:{self.port}/host/list/saves',
                                     headers={'Host': 'attacker.example'})
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(req)
        caught.exception.close()
        self.assertFalse((self.files / 'saves' / 'evil').exists())
        with socket.create_connection(('127.0.0.1', self.port)) as s:
            s.sendall(b'PUT /host/file/saves/x HTTP/1.1\r\nHost: localhost\r\nContent-Length: abc\r\n\r\n')
            self.assertIn(b' 400 ', s.recv(200))

    def test_info_names_the_saves_folder(self):
        status, body = self.request('GET', '/host/info')
        self.assertEqual(status, 200)
        self.assertIn(b'saves\t', body)


if __name__ == '__main__':
    unittest.main()
