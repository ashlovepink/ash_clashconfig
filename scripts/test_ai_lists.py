import importlib.util
from pathlib import Path
import unittest
import subprocess
import sys
import tempfile

spec = importlib.util.spec_from_file_location('ai_lists', Path(__file__).with_name('update-ai-lists.py'))
ai = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ai)


class ListUpdateTests(unittest.TestCase):
    def test_new_upstream_entries_are_partitioned_without_changing_match_types(self):
        original = ai.parse_rules('DOMAIN-KEYWORD,openai\nDOMAIN-SUFFIX,new.claude.example\nDOMAIN,new.google.example\nDOMAIN,new.other.example\nDOMAIN-SUFFIX,anyrouter.example\n')
        groups = ai.split_rules(original)
        self.assertEqual(groups['GPT'], ['DOMAIN-KEYWORD,openai'])
        self.assertEqual(groups['Claude'], ['DOMAIN-SUFFIX,new.claude.example'])
        self.assertEqual(groups['GoogleAI'], ['DOMAIN,new.google.example'])
        self.assertEqual(groups['AI'], ['DOMAIN,new.other.example'])
        self.assertEqual(groups['AnyRouter'], ['DOMAIN-SUFFIX,anyrouter.example'])
        self.assertEqual(set(sum(groups.values(), [])), set(original))

    def test_google_services_keep_download_cdn_and_ip_rules_out(self):
        text = 'DOMAIN-KEYWORD,google\nDOMAIN-KEYWORD,gmail\nDOMAIN-SUFFIX,gvt1.com\nDOMAIN-SUFFIX,gvt3.com\nDOMAIN-SUFFIX,new-google-service.example\nIP-CIDR,74.125.0.0/16,no-resolve\n'
        output = ai.build_google_services(text)['Google-Services.list']
        self.assertIn('DOMAIN-KEYWORD,google\n', output)
        self.assertIn('DOMAIN-SUFFIX,new-google-service.example\n', output)
        self.assertNotIn('gvt1.com', output)
        self.assertNotIn('gvt3.com', output)
        self.assertNotIn('IP-CIDR', output)
        downloads = ai.build_google_services(text, 'DOMAIN,update.googleapis.com\nDOMAIN,accounts.google.com\n')['Google-Downloads.list']
        self.assertIn('DOMAIN,update.googleapis.com\n', downloads)
        self.assertIn('DOMAIN-SUFFIX,gvt1.com\n', downloads)
        self.assertNotIn('accounts.google.com', downloads)
        for bad in ['', '<html>error</html>', 'DOMAIN-KEYWORD,google\nUNKNOWN,x\n']:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                ai.build_google_services(bad)

    def test_expanded_google_retains_legacy_and_regex_without_tenant_takeover(self):
        import json
        legacy = 'DOMAIN-KEYWORD,google\nDOMAIN-KEYWORD,gmail\nDOMAIN-SUFFIX,gvt1.com\n'
        expanded = ('DOMAIN-SUFFIX,google.com\nDOMAIN-SUFFIX,idx.dev\n'
                    'DOMAIN-SUFFIX,run.app\nDOMAIN-SUFFIX,appspot.com\n'
                    'DOMAIN-SUFFIX,gvt9.com\nDOMAIN-REGEX,^test[0-9]+\\.example$\n')
        outputs = ai.build_google_services(legacy, '', expanded, 'DOMAIN-SUFFIX,firebase.studio\n')
        rules = ai.parse_google_rules(outputs['Google-Services.list'])
        self.assertTrue(set(ai.parse_rules(legacy)) - {'DOMAIN-SUFFIX,gvt1.com'} <= set(rules))
        self.assertIn('DOMAIN-SUFFIX,idx.dev', rules)
        self.assertIn('DOMAIN-SUFFIX,firebase.studio', rules)
        self.assertIn('DOMAIN-REGEX,^test[0-9]+\\.example$', rules)
        self.assertNotIn('DOMAIN-SUFFIX,run.app', rules)
        self.assertNotIn('DOMAIN-SUFFIX,appspot.com', rules)
        self.assertNotIn('DOMAIN-SUFFIX,gvt9.com', rules)
        self.assertIn('DOMAIN-SUFFIX,gvt9.com', outputs['Google-Downloads.list'])
        report = json.loads(outputs['Google-Coverage.json'])
        self.assertEqual(len(report['tenant_excluded_rules']), 2)
        for bad in ['', '<html>error</html>', 'DOMAIN-SUFFIX,idx.dev\n', 'DOMAIN-SUFFIX,google.com\nDOMAIN-REGEX,[\n']:
            with self.subTest(source=bad), self.assertRaises(ValueError):
                ai.build_google_services(legacy, '', bad)

    def test_ambiguous_entry_stays_in_AI(self):
        self.assertEqual(ai.product('DOMAIN,claude-openai.example'), 'AI')

    def test_invalid_or_empty_upstream_is_rejected(self):
        for source in ['', '# empty', '<html>error</html>', 'DOMAIN-SUFFIX,', 'UNKNOWN,new.example', 'DOMAIN,a.example,unexpected']:
            with self.subTest(source=source), self.assertRaises(ValueError):
                ai.parse_rules(source)

    def test_missing_product_refuses_to_publish_empty_list(self):
        with self.assertRaises(ValueError):
            ai.split_rules(['DOMAIN,new.google.example'])

    def test_existing_provider_URL_is_read_from_config(self):
        self.assertEqual(ai.source_url('rule-providers:\n  AI:\n    url: https://example.test/AI.list\n    type: http\n  GPT:\n    url: https://example.test/GPT.list\n', 'AI'), 'https://example.test/AI.list')

    def test_failed_refresh_does_not_replace_existing_lists(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / 'Rullset'
            target.mkdir()
            names = ['AI-GoogleAI.list', 'AI-GPT.list', 'AI-Claude.list', 'AI-AnyRouter.list', 'AI-Coverage.json', 'Google-Services.list', 'Google-Downloads.list', 'Google-Coverage.json']
            for name in names:
                (target / name).write_text('last valid output')
            upstream = root / 'bad-upstream.txt'
            upstream.write_text('<html>upstream error</html>')
            legacy = root / 'legacy.txt'
            legacy.write_text('DOMAIN-KEYWORD,openai\n')
            result = subprocess.run([sys.executable, str(Path(__file__).with_name('update-ai-lists.py')),
                                     '--source-file', str(upstream), '--openai-file', str(legacy),
                                     '--output-root', str(root)], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            for name in names:
                self.assertEqual((target / name).read_text(), 'last valid output')
            # A late failure in the new Google source must also leave every AI output intact.
            upstream.write_text('DOMAIN-SUFFIX,google.example\nDOMAIN-SUFFIX,openai.example\nDOMAIN-SUFFIX,claude.example\nDOMAIN-SUFFIX,anyrouter.example\n')
            google = root / 'google.txt'
            google.write_text('DOMAIN-KEYWORD,google\n')
            cn = root / 'google-cn.txt'
            cn.write_text('DOMAIN,dl.google.com\n')
            expanded = root / 'expanded.txt'
            expanded.write_text('')
            result = subprocess.run([sys.executable, str(Path(__file__).with_name('update-ai-lists.py')),
                                     '--source-file', str(upstream), '--openai-file', str(legacy),
                                     '--google-file', str(google), '--google-cn-file', str(cn),
                                     '--google-expanded-file', str(expanded), '--output-root', str(root)], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            for name in names:
                self.assertEqual((target / name).read_text(), 'last valid output')


if __name__ == '__main__':
    unittest.main()
