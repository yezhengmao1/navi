import argparse
import unittest
from unittest.mock import patch

import alist


class AListTests(unittest.TestCase):
    def run_cmd(self, *args):
        return alist.execute(alist.parser().parse_args(args))

    @patch('alist.request')
    @patch.dict('os.environ', {}, clear=True)
    def test_guest_list(self, request):
        request.return_value = {'content': [{'name': '资料', 'is_dir': True, 'sign': 'hidden'}], 'total': 1}
        result = self.run_cmd('ls', '/', '--page', '2', '--limit', '10')
        request.assert_called_once_with('/api/fs/list', {'path': '/', 'page': 2, 'per_page': 10, 'refresh': False}, None)
        self.assertNotIn('sign', result['entries'][0])

    @patch('alist.request')
    @patch.dict('os.environ', {}, clear=True)
    def test_preview_and_guest_refusal(self, request):
        self.assertTrue(self.run_cmd('rename', '/a', 'b')['preview'])
        with self.assertRaises(alist.AListError):
            self.run_cmd('mkdir', '/new', '--apply')
        with self.assertRaises(alist.AListError):
            self.run_cmd('rename', '/', 'new', '--apply')
        request.assert_not_called()

    @patch('alist.request')
    @patch.dict('os.environ', {'ALIST_TOKEN': 'test-token'}, clear=True)
    def test_rename(self, request):
        self.run_cmd('rename', '/资料/a', 'b', '--apply')
        request.assert_called_once_with('/api/fs/rename', {'path': '/资料/a', 'name': 'b'}, 'test-token')

    @patch('alist.request')
    @patch.dict('os.environ', {'ALIST_USERNAME': 'u', 'ALIST_PASSWORD': 'p'}, clear=True)
    def test_account_login(self, request):
        request.side_effect = [{'token': 'test-token'}, {'name': 'a', 'raw_url': 'hidden'}]
        self.assertNotIn('raw_url', self.run_cmd('stat', '/a'))
        self.assertEqual(request.call_args.args, ('/api/fs/get', {'path': '/a'}, 'test-token'))

    def test_paths(self):
        for value in ('relative', '/资料/../a', '/a\\b', '/a\nb'):
            with self.assertRaises(argparse.ArgumentTypeError):
                alist.path(value)
