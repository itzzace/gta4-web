#!/usr/bin/env python3
"""Check play.py's port choice (--port, --port=, GTA4_WEB_PORT) and that it reaches serve.py and the browser."""
import importlib.util
import io
import os
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('play', Path(__file__).with_name('play.py'))
play = importlib.util.module_from_spec(spec)
spec.loader.exec_module(play)


def take(args, env=None):
    args = list(args)
    environ = {'GTA4_WEB_PORT': env} if env is not None else {}
    with patch.dict(os.environ, environ, clear=True):
        return play.take_port(args), args


class TakePortTest(unittest.TestCase):
    def test_default(self):
        self.assertEqual(take([]), (8765, []))
        self.assertEqual(take(['disc.iso', 'tu']), (8765, ['disc.iso', 'tu']))

    def test_flag_forms_and_positions(self):
        self.assertEqual(take(['--port', '9000']), (9000, []))
        self.assertEqual(take(['--port=9001', 'disc.iso']), (9001, ['disc.iso']))
        self.assertEqual(take(['disc.iso', 'tu', '--port', '9002']), (9002, ['disc.iso', 'tu']))
        self.assertEqual(take(['disc.iso', '--port', '9003', 'tu']), (9003, ['disc.iso', 'tu']))

    def test_environment(self):
        self.assertEqual(take([], env='9100'), (9100, []))
        self.assertEqual(take(['--port', '9004'], env='9100'), (9004, []))

    def test_bad_ports_stop(self):
        # (65535 is out: Wi-Fi mode also needs port + 1)
        for args, env in [(['--port', 'abc'], None), (['--port'], None), (['--port='], None),
                          (['--port', '0'], None), (['--port', '-1'], None), (['--port', '65535'], None), (['--port', '\u00b2'], None),
                          ([], 'abc')]:
            with self.subTest(args=args, env=env), patch('sys.stdout', io.StringIO()):
                with self.assertRaises(SystemExit):
                    take(args, env)


class MainTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root / 'game-files').mkdir()
        (root / 'game-files' / 'disc.iso').write_bytes(b'')
        (root / 'game-files' / play.UPDATE_NAME).write_bytes(b'')
        (root / 'web' / 'build' / 'link').mkdir(parents=True)
        (root / 'web' / 'build' / 'link' / 'gta4.wasm').write_bytes(b'')
        for name, value in [('ROOT', str(root)), ('FILES', str(root / 'game-files'))]:
            patcher = patch.object(play, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = patch.dict(os.environ, {}, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_main(self, *args):
        # (main reconfigures stdout, which StringIO can't do)
        out = io.TextIOWrapper(io.BytesIO(), encoding='utf-8')
        with patch('sys.argv', ['play.py', *args]), patch('sys.stdout', out), \
                patch.object(play.subprocess, 'Popen') as popen, patch.object(play.webbrowser, 'open') as browser, \
                patch.object(play.threading, 'Thread') as thread:
            play.main()
        out.flush()
        return popen, browser, thread, out.buffer.getvalue().decode()

    def free_port(self):
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            return s.getsockname()[1]

    def test_port_reaches_server_and_page(self):
        port = self.free_port()
        popen, browser, thread, out = self.run_main('--port', str(port))
        command = popen.call_args.args[0]
        self.assertEqual(command[-1], str(port))
        self.assertTrue(command[4].endswith('disc.iso'))
        self.assertTrue(command[5].endswith(play.UPDATE_NAME))
        self.assertIn(f'http://localhost:{port}/', out)
        thread.assert_called_once()

    def test_taken_port_points_at_flag(self):
        with socket.socket() as busy:
            busy.bind(('127.0.0.1', 0))
            busy.listen()
            port = busy.getsockname()[1]
            popen, browser, thread, out = self.run_main(f'--port={port}')
        popen.assert_not_called()
        browser.assert_called_once_with(f'http://localhost:{port}/')
        self.assertIn(f'--port {port + 1}', out)


if __name__ == '__main__':
    unittest.main()
