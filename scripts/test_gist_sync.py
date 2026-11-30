import copy
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('sync', Path(__file__).with_name('gist-auto-sync.py'))
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


def fixture():
    return {'collections': [{'name': 'combo', 'subscriptions': ['a'], 'subUserinfo': 'computed'}],
            'subs': [{'name': 'a', 'url': 'https://example.test/private'}],
            'files': [{'name': 'file', 'sourceName': 'combo', 'process': []}],
            'artifacts': [{'name': 'one', 'sync': True, 'updated': 1, 'url': 'old'},
                          {'name': 'two', 'sync': True}, {'name': 'disabled', 'sync': False}]}


class SyncTests(unittest.TestCase):
    def test_computed_flows_and_published_timestamps_cannot_loop(self):
        store = fixture(); before = sync.revision(store)
        store['collections'][0]['subUserinfo'] = 'new used counter'
        store['artifacts'][0].update(updated=999, url='new published URL')
        store['ash_flow_state_v1:combo'] = {'updatedAt': 'now'}
        self.assertEqual(before, sync.revision(store))

    def test_member_edit_enqueues_all_enabled_artifacts_and_keeps_names(self):
        store = fixture(); state = {}; sync.schedule(store, state, 0)
        state['pending'].clear()
        store['collections'][0]['subscriptions'].append('b')
        sync.schedule(store, state, 10)
        self.assertEqual(set(state['pending']), {'one', 'two'})
        self.assertEqual(store['collections'][0]['subscriptions'], ['a', 'b'])
        self.assertTrue(all(j['next_attempt'] == 12 for j in state['pending'].values()))

    def test_one_failure_does_not_skip_other_artifacts_or_mark_it_verified(self):
        state = {}; sync.schedule(fixture(), state, 0)
        def publish(name, revision):
            if name == 'one': raise TimeoutError()
        sync.process_jobs(state, publish, 3)
        self.assertIn('one', state['pending'])
        self.assertNotIn('one', state.get('verified', {}))
        self.assertIn('two', state['verified'])
        restarted = copy.deepcopy(state)
        sync.process_jobs(restarted, lambda *args: None, float('inf'))
        self.assertFalse(restarted['pending'])
        self.assertIn('one', restarted['verified'])

    def test_failed_hourly_upload_is_retried_without_another_edit(self):
        store = fixture(); state = {}; sync.schedule(store, state, 0)
        sync.process_jobs(state, lambda *args: None, 3)
        # No save event: simulate an old successful publication and a failed next cron.
        for item in state['verified'].values(): item['verified_at'] = 100
        sync.schedule_overdue(store, state, 3761)
        self.assertEqual(set(state['pending']), {'one', 'two'})
        self.assertTrue(all(j['reason'] == 'hourly_publication_overdue' for j in state['pending'].values()))
        state['pending'].clear()
        for artifact in store['artifacts']: artifact['updated'] = 3750 * 1000
        sync.schedule_overdue(store, state, 3761)
        self.assertFalse(state['pending'])  # A successful native cron needs no duplicate upload.

    def test_source_script_or_account_change_invalidates_previous_success(self):
        store = fixture(); state = {}; sync.schedule(store, state, 0)
        sync.process_jobs(state, lambda *args: None, 3)
        for change in [lambda: store['files'][0]['process'].append({'script': 'new'}),
                       lambda: store['subs'][0].update(url='https://new-account.test/private')]:
            change(); sync.schedule(store, state, 10)
            self.assertEqual(len(state['pending']), 2)
            self.assertNotEqual(state['pending']['one']['revision'], state['verified']['one']['revision'])
            sync.process_jobs(state, lambda *args: None, 13)


if __name__ == '__main__': unittest.main()
