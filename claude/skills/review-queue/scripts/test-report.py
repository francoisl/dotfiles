#!/usr/bin/env python3
"""Regression tests for saved review results and private browser output."""

import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from textwrap import dedent
from unittest.mock import patch


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


renderer = load_module('renderer', 'render-report.py')
fetcher = load_module('fetcher', 'fetch-queue.py')


def metadata(number, **values):
    item = {
        'repo': 'ExampleRepo', 'number': number, 'title': f'Example change {number}',
        'url': f'https://github.com/ExampleOrg/ExampleRepo/pull/{number}',
        'author': 'example-user', 'churn': 12, 'files': 2, 'additions': 8, 'deletions': 4,
    }
    item.update(values)
    return item


def verdict(directory, number, status='NEEDS_CHANGES', corrected=False, report='## Finding\n\nA real issue.'):
    stem = f'ExampleRepo-{number}' + ('.corrected' if corrected else '')
    path = directory / f'{stem}.verdict'
    report_path = directory / f'{stem}.md'
    report_path.write_text(report, encoding='utf-8')
    path.write_text(
        f'PR: ExampleRepo#{number}\nVERDICT: {status}\nBLOCKING: 1\nTOTAL: 1\n'
        f'ONE_LINER: Check the changed behavior.\nTOP: src/example.py:12 - Example issue\n'
        f'REPORT: {report_path}\nHEAD: {"a" * 40}\n', encoding='utf-8',
    )
    return path


class ReportTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def queue(self, **values):
        queue = {'owner': 'ExampleOrg', 'review': [], 'skipped': [], 'deferred': [], 'errors': []}
        queue.update(values)
        (self.directory / 'queue.json').write_text(json.dumps(queue), encoding='utf-8')

    def test_all_queue_buckets_and_missing_verdict_are_visible(self):
        waiting = metadata(3, reason='you requested changes; waiting on author', state='OPEN',
                           head='b' * 40, myReview='CHANGES_REQUESTED', myReviewCommit='b' * 40)
        self.queue(review=[metadata(1), metadata(2)], skipped=[waiting],
                   deferred=[metadata(4)], errors=[{'url': metadata(5)['url'], '_error': 'Offline'}])
        verdict(self.directory, 1, status='READY_TO_MERGE')
        prs = renderer.build_snapshot(self.directory)['prs']
        self.assertEqual([pr['status'] for pr in prs], [
            'READY_TO_MERGE', 'NEEDS_HUMAN', 'SKIPPED', 'DEFERRED', 'ERROR',
        ])
        self.assertIn('missing', prs[1]['summary'])
        self.assertEqual(prs[2]['myReview'], 'CHANGES_REQUESTED')
        self.assertEqual(prs[2]['myReviewCommit'], prs[2]['currentHead'])
        self.assertEqual(prs[-1]['summary'], 'Offline')
        self.assertEqual(prs[0]['head'], 'a' * 40)

    def test_corrected_review_wins_without_duplicate_pr(self):
        verdict(self.directory, 1)
        verdict(self.directory, 1, status='READY_TO_MERGE', corrected=True, report='Corrected findings.')
        snapshot = renderer.build_snapshot(self.directory)
        self.assertEqual(len(snapshot['prs']), 1)
        self.assertTrue(snapshot['prs'][0]['corrected'])
        self.assertEqual(snapshot['prs'][0]['status'], 'READY_TO_MERGE')
        self.assertEqual(snapshot['prs'][0]['report'], 'Corrected findings.')

    def test_targets_keep_a_failed_pr_that_never_wrote_a_verdict(self):
        (self.directory / 'targets.txt').write_text('ExampleRepo 1\nExampleRepo 2\n', encoding='utf-8')
        verdict(self.directory, 1)
        self.assertEqual(len(renderer.build_snapshot(self.directory)['prs']), 2)

    def test_report_content_cannot_close_the_json_script(self):
        malicious = '</script><img src=x onerror="window.injected=true"> & private text'
        self.queue(review=[metadata(1, title=malicious)])
        verdict(self.directory, 1, report=malicious)
        html = renderer.render_html(renderer.build_snapshot(self.directory))
        payload = html.split('<script id="snapshot" type="application/json">', 1)[1].split('</script>', 1)[0]
        self.assertNotIn('<', payload)
        self.assertNotIn('&', payload)
        self.assertEqual(json.loads(payload)['prs'][0]['report'], malicious)

    def test_report_cannot_read_a_file_outside_the_batch(self):
        path = verdict(self.directory, 1)
        with tempfile.TemporaryDirectory() as other:
            private = Path(other) / 'unrelated.md'
            private.write_text('Unrelated private data', encoding='utf-8')
            path.write_text(f'VERDICT: NEEDS_HUMAN\nREPORT: {private}\n', encoding='utf-8')
            self.assertNotIn('Unrelated private data', renderer.build_snapshot(self.directory)['prs'][0]['report'])
            path.with_suffix('.md').unlink()
            path.with_suffix('.md').symlink_to(private)
            self.assertEqual(renderer.build_snapshot(self.directory)['prs'][0]['report'], '')

    def test_invalid_verdict_and_unsafe_url_do_not_look_ready(self):
        self.queue(review=[metadata(1)])
        verdict(self.directory, 1, status='APPROVED_MAYBE')
        self.assertEqual(renderer.build_snapshot(self.directory)['prs'][0]['status'], 'NEEDS_HUMAN')
        self.queue(review=[metadata(1, url='javascript:alert(1)')])
        with self.assertRaisesRegex(ValueError, 'Unexpected GitHub PR URL'):
            renderer.build_snapshot(self.directory)

    def test_checkbox_identity_survives_regeneration_but_resets_for_changed_findings(self):
        self.queue(review=[metadata(1)])
        path = verdict(self.directory, 1)
        original = renderer.build_snapshot(self.directory)
        self.assertEqual(original['prs'][0]['id'], renderer.build_snapshot(self.directory)['prs'][0]['id'])
        path.with_suffix('.md').write_text('A newly found bug.', encoding='utf-8')
        updated = renderer.build_snapshot(self.directory)
        self.assertEqual(original['batchId'], updated['batchId'])
        self.assertNotEqual(original['prs'][0]['id'], updated['prs'][0]['id'])

    def test_generated_html_is_private_and_can_replace_an_existing_snapshot(self):
        output = self.directory / 'index.html'
        renderer.write_html(output, 'first')
        renderer.write_html(output, 'second')
        self.assertEqual(output.read_text(encoding='utf-8'), 'second')
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def test_latest_report_publishes_private_refresh_data_without_refreshing_the_archive(self):
        self.queue(review=[metadata(1)])
        verdict(self.directory, 1, report='</script><img src=x onerror="window.injected=true">')
        output = self.directory / 'latest' / 'custom report.html'
        args = ['render-report.py', str(self.directory), '--output', str(output), '--no-open']
        with patch('sys.argv', args), patch('builtins.print'), patch.object(renderer.webbrowser, 'open') as open_browser:
            self.assertEqual(renderer.main(), 0)
            open_browser.assert_not_called()

        def snapshot(path):
            return json.loads(path.read_text(encoding='utf-8').split(
                '<script id="snapshot" type="application/json">', 1)[1].split('</script>', 1)[0])

        latest = snapshot(output)
        archive = snapshot(self.directory / 'index.html')
        self.assertEqual(latest['refreshFile'], 'custom report.refresh.js')
        self.assertNotIn('refreshFile', archive)
        refresh = output.with_suffix('.refresh.js')
        script = refresh.read_text(encoding='utf-8')
        self.assertTrue(script.startswith('window.reviewQueueRefresh('))
        self.assertEqual(json.loads(script.removeprefix('window.reviewQueueRefresh(').removesuffix(');\n')), latest)
        self.assertNotIn('<', script)
        self.assertEqual(refresh.stat().st_mode & 0o777, 0o600)

        verdict(self.directory, 1, status='READY_TO_MERGE', report='Updated review.')
        with patch('sys.argv', args), patch('builtins.print'):
            self.assertEqual(renderer.main(), 0)
        self.assertIn('Updated review.', refresh.read_text(encoding='utf-8'))
        self.assertEqual(snapshot(output)['prs'][0]['status'], 'READY_TO_MERGE')

    def test_fetcher_saves_metadata_without_changing_selection(self):
        output = self.directory / 'queue.json'
        raw = {
            'number': 1, 'title': 'Long title ' * 20, 'url': metadata(1)['url'],
            'author': {'login': 'example-user'}, 'additions': 8, 'deletions': 4, 'changedFiles': 2,
        }

        def fake_gh(args, **_):
            from subprocess import CompletedProcess
            if args[:2] == ['api', 'user']:
                payload = 'example-user'
            elif args[:2] == ['search', 'prs']:
                payload = json.dumps([{'url': metadata(1)['url']}])
            else:
                payload = json.dumps(raw)
            return CompletedProcess(args, 0, payload, '')

        with patch.object(fetcher, 'gh', side_effect=fake_gh), patch.object(fetcher, 'triage', return_value=None):
            with patch('sys.argv', ['fetch-queue.py', '--output', str(output)]), patch('builtins.print'):
                fetcher.main()
        queue = json.loads(output.read_text(encoding='utf-8'))
        self.assertEqual(queue['review'][0]['title'], raw['title'])
        self.assertEqual(queue['review'][0]['additions'], 8)
        self.assertEqual(queue['review'][0]['deletions'], 4)
        self.assertIn('captured_at', queue)
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def test_batch_keeps_failed_reviews_and_builds_the_browser_report(self):
        batch = self.directory / 'batch'
        home = self.directory / 'home'
        env = dict(os.environ, HOME=str(home), RQ_CLONE_ROOT=str(self.directory / 'missing-clones'),
                   RQ_OWNER='ExampleOrg', RQ_JOBS='2')
        result = subprocess.run([
            'bash', str(Path(__file__).with_name('run-batch.sh')), str(batch), 'medium',
            'ExampleRepo', '1', 'OtherRepo', '2',
        ], env=env, capture_output=True, text=True, timeout=30, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((batch / 'index.html').is_file(), result.stdout)
        self.assertTrue((home / '.local' / 'share' / 'review-queue' / 'index.html').is_file())
        prs = renderer.build_snapshot(batch)['prs']
        self.assertEqual(len(prs), 2)
        self.assertTrue(all(pr['status'] == 'NEEDS_HUMAN' for pr in prs))
        self.assertTrue(all('No local clone' in pr['summary'] for pr in prs))

    def test_dashboard_search_paginates_and_deduplicates_all_review_and_authored_searches(self):
        from subprocess import CompletedProcess
        calls = []

        def fake_gh(args, **_):
            calls.append(args)
            items = [{'html_url': metadata(1)['url'], 'pull_request': {}}]
            for qualifier, number in [('reviewed-by', 2), ('assignee', 3), ('author', 4)]:
                if f'{qualifier}:example-user' in ' '.join(args):
                    items.append({'html_url': metadata(number)['url'], 'pull_request': {}})
            pages = [{'total_count': len(items), 'items': items[:1]}, {'total_count': len(items), 'items': items[1:]}]
            return CompletedProcess(args, 0, json.dumps(pages), '')

        with patch.object(fetcher, 'gh', side_effect=fake_gh):
            urls = fetcher.all_requested_urls('example-user', include_assigned=True)
        self.assertEqual(urls, [metadata(number)['url'] for number in range(1, 5)])
        self.assertTrue(all('--paginate' in call and '--slurp' in call for call in calls))
        self.assertTrue(all('is:pr is:open' in ' '.join(call) for call in calls))
        self.assertEqual(len(calls), 4)

    def test_dashboard_keeps_completed_github_reviews_and_authored_prs_visible(self):
        from subprocess import CompletedProcess
        output = self.directory / 'queue.json'

        def fake_gh(args, **_):
            if args[:2] == ['api', 'user']:
                payload = 'example-user'
            elif 'search/issues' in args:
                numbers = [1, 3] if 'reviewed-by:example-user' in ' '.join(args) else [2] if 'author:example-user' in ' '.join(args) else []
                payload = json.dumps([{'total_count': len(numbers), 'items': [
                    {'html_url': metadata(number)['url'], 'pull_request': {}} for number in numbers
                ]}])
            else:
                number = int(args[2].rsplit('/', 1)[-1])
                payload = json.dumps({
                    'number': number, 'title': f'Example change {number}', 'url': metadata(number)['url'],
                    'author': {'login': 'EXAMPLE-USER' if number == 2 else 'other-author'},
                    'reviewRequests': [], 'latestReviews': [] if number == 2 else [
                        {'author': {'login': 'example-user'}, 'state': 'APPROVED' if number == 3 else 'COMMENTED',
                         'submittedAt': '2026-01-01T12:00:00Z'},
                    ],
                    'reviews': [] if number == 2 else [
                        {'author': {'login': 'example-user'}, 'state': 'APPROVED' if number == 3 else 'COMMENTED',
                         'submittedAt': '2026-01-01T12:00:00Z', 'commit': {'oid': 'a' * 40}},
                    ],
                })
            return CompletedProcess(args, 0, payload, '')

        with patch.object(fetcher, 'gh', side_effect=fake_gh), patch.object(fetcher.os.path, 'exists', return_value=True):
            with patch('sys.argv', ['fetch-queue.py', '--include-assigned', '--output', str(output)]), patch('builtins.print'):
                fetcher.main()
        queue = json.loads(output.read_text(encoding='utf-8'))
        self.assertEqual(queue['total_awaiting_review'], 3)
        self.assertEqual(queue['review'][0]['number'], 1)
        self.assertEqual(queue['review'][0]['myReview'], 'COMMENTED')
        self.assertEqual(queue['review'][0]['myReviewAt'], '2026-01-01T12:00:00Z')
        self.assertEqual(queue['review'][0]['myReviewCommit'], 'a' * 40)
        skipped = {item['number']: item for item in queue['skipped']}
        self.assertIn('you authored this PR', skipped[2]['reason'])
        self.assertEqual(skipped[3]['reason'], 'you already approved it')
        self.assertEqual(skipped[3]['myReview'], 'APPROVED')

    def test_review_commit_must_belong_to_the_latest_submitted_review(self):
        latest = {'author': {'login': 'example-user'}, 'state': 'COMMENTED', 'submittedAt': '2026-01-02T12:00:00Z'}
        older = {'author': {'login': 'example-user'}, 'state': 'APPROVED',
                 'submittedAt': '2026-01-01T12:00:00Z', 'commit': {'oid': 'b' * 40}}
        raw = {'latestReviews': [latest], 'reviews': [older]}
        self.assertEqual(fetcher.my_review_details(raw, 'EXAMPLE-USER')['commit'], '')
        raw['reviews'].append(dict(latest, commit={'oid': 'a' * 40}))
        details = fetcher.my_review_details(raw, 'example-user')
        self.assertEqual(details['state'], 'COMMENTED')
        self.assertEqual(details['submittedAt'], latest['submittedAt'])
        self.assertEqual(details['commit'], 'a' * 40)

    def test_missing_review_commit_is_paginated_or_left_unhandled_on_api_failure(self):
        from subprocess import CompletedProcess
        for failure in (False, True):
            calls = []
            output = self.directory / 'queue.json'

            def fake_gh(args, **_):
                calls.append(args)
                if args[:2] == ['api', 'user']:
                    payload = 'example-user'
                elif args[:2] == ['pr', 'view']:
                    payload = json.dumps({
                        'number': 1, 'title': 'Example change', 'url': metadata(1)['url'],
                        'author': {'login': 'other-author'}, 'latestReviews': [{
                            'author': {'login': 'example-user'}, 'state': 'COMMENTED', 'submittedAt': '2026-01-02T12:00:00Z',
                        }],
                    })
                else:
                    if failure:
                        return CompletedProcess(args, 1, '', 'Offline')
                    payload = json.dumps([[{'user': {'login': 'example-user'}, 'state': 'COMMENTED',
                                           'submitted_at': '2026-01-02T12:00:00Z', 'commit_id': 'a' * 40}]])
                return CompletedProcess(args, 0, payload, '')

            with self.subTest(failure=failure), patch.object(fetcher, 'gh', side_effect=fake_gh):
                with patch.object(fetcher.os.path, 'exists', return_value=True), patch('builtins.print'):
                    with patch('sys.argv', ['fetch-queue.py', '--pr-url', metadata(1)['url'], '--output', str(output)]):
                        fetcher.main()
            item = json.loads(output.read_text(encoding='utf-8'))['review'][0]
            self.assertEqual(item['myReviewCommit'], '' if failure else 'a' * 40)
            self.assertEqual(bool(item['reviewSyncError']), failure)
            self.assertTrue(any('--paginate' in call and '--slurp' in call for call in calls))

    def test_incomplete_dashboard_search_fails_instead_of_publishing_a_partial_queue(self):
        from subprocess import CompletedProcess
        for page in [{'total_count': 1001}, {'total_count': 1, 'incomplete_results': True}]:
            with patch.object(fetcher, 'gh', return_value=CompletedProcess([], 0, json.dumps([page]), '')):
                with self.assertRaises(SystemExit), patch('sys.stderr'):
                    fetcher.all_requested_urls('example-user')

    def test_new_review_request_is_not_skipped_because_of_an_old_approval(self):
        raw = {'title': 'Example change', '_repo': 'ExampleRepo', '_ci': 'PASSING',
               '_my_review_details': {'state': 'APPROVED'}, '_review_requested': False}
        with patch.object(fetcher.os.path, 'exists', return_value=True):
            self.assertEqual(fetcher.triage(raw, 'example-user'), 'you already approved it')
            raw['_review_requested'] = True
            self.assertIsNone(fetcher.triage(raw, 'example-user'))

    def test_changes_request_waits_for_new_head_or_review_request(self):
        reviewed_commit = 'a' * 40
        raw = {'title': 'Example change', '_repo': 'ExampleRepo', '_ci': 'PASSING',
               '_my_review_details': {'state': 'CHANGES_REQUESTED', 'commit': reviewed_commit},
               '_review_requested': False, 'headRefOid': reviewed_commit}
        with patch.object(fetcher.os.path, 'exists', return_value=True):
            self.assertEqual(fetcher.triage(raw, 'example-user'), 'you requested changes; waiting on author')
            self.assertIsNone(fetcher.triage(dict(raw, headRefOid='b' * 40), 'example-user'))
            self.assertIsNone(fetcher.triage(dict(raw, _review_requested=True), 'example-user'))
            raw['_my_review_details']['commit'] = ''
            self.assertIn('could not verify', fetcher.triage(raw, 'example-user'))

    def test_reviewer_checklist_failure_does_not_block_review(self):
        checklist = {'workflowName': 'PR Reviewer Checklist', 'name': 'checklist', 'conclusion': 'FAILURE'}
        pending = {'name': 'Unit tests', 'status': 'IN_PROGRESS'}
        failures = [
            {'name': 'Unit tests', 'conclusion': 'FAILURE'},
            dict(checklist, workflowName='Release Checklist'),
            dict(checklist, name='Unit tests'),
        ]
        self.assertEqual(fetcher.ci_state({'statusCheckRollup': [checklist]}), ('PASSING', ['checklist']))
        self.assertEqual(fetcher.ci_state({'statusCheckRollup': [checklist, pending]}), ('PENDING', ['checklist']))
        for failure in failures:
            with self.subTest(failure=failure):
                self.assertEqual(fetcher.ci_state({'statusCheckRollup': [checklist, failure]}), ('FAILING', ['checklist']))
        for context in ('PR Reviewer Checklist', 'PR Reviewer Checklist / checklist'):
            with self.subTest(context=context):
                self.assertEqual(fetcher.ci_state({'statusCheckRollup': [{'context': context, 'state': 'FAILURE'}]}),
                                 ('PASSING', [context]))


class ReviewDriverTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        tools = self.directory / 'bin'
        tools.mkdir()
        self.calls = self.directory / 'calls.jsonl'
        clones = self.directory / 'clones'
        for repo in ('ExampleRepo', 'OtherRepo'):
            (clones / repo / '.git').mkdir(parents=True)
        self.env = dict(os.environ, PATH=f'{tools}{os.pathsep}{os.environ["PATH"]}',
                        HOME=str(self.directory / 'home'), TMPDIR=str(self.directory),
                        RQ_CLONE_ROOT=str(clones), RQ_OWNER='ExampleOrg', RQ_JOBS='2',
                        TEST_REVIEW_CALLS=str(self.calls), TEST_REVIEW_EXIT='0')
        scripts = {
            'timeout': '#!/usr/bin/env bash\nshift\nexec "$@"\n',
            'git': dedent('''\
                #!/usr/bin/env python3
                import shutil
                import sys
                from pathlib import Path
                args = sys.argv[1:]
                if args[:1] == ['-C']:
                    args = args[2:]
                if args[:1] == ['rev-parse']:
                    print('a' * 40)
                elif args[:2] == ['worktree', 'add']:
                    Path(args[-2]).mkdir()
                elif args[:2] == ['worktree', 'remove']:
                    shutil.rmtree(args[-1])
                '''),
            'claude': dedent('''\
                #!/usr/bin/env python3
                import json
                import os
                import sys
                classifier = '--model' in sys.argv
                with open(os.environ['TEST_REVIEW_CALLS'], 'a') as calls:
                    calls.write(json.dumps({'args': sys.argv[1:], 'cwd': os.getcwd(),
                                            'stdin': sys.stdin.read() if classifier else ''}) + '\\n')
                if classifier:
                    print('VERDICT: READY_TO_MERGE\\nBLOCKING: 0\\nTOTAL: 0\\nONE_LINER: No blockers.\\nTOP: none')
                else:
                    code = int(os.environ['TEST_REVIEW_EXIT'])
                    print('Unknown skill' if code else 'No findings in this review.')
                    sys.exit(code)
                '''),
        }
        for name, contents in scripts.items():
            executable = tools / name
            executable.write_text(contents, encoding='utf-8')
            executable.chmod(0o700)

    def tearDown(self):
        self.temp.cleanup()

    def run_batch(self, *options, level='medium', pairs=('ExampleRepo', '1', 'OtherRepo', '2')):
        return subprocess.run([
            'bash', str(Path(__file__).with_name('run-batch.sh')), str(self.directory / 'batch'), level,
            *options, *pairs,
        ], env=self.env, capture_output=True, text=True, timeout=30, check=False)

    def review_calls(self):
        calls = [json.loads(line) for line in self.calls.read_text(encoding='utf-8').splitlines()]
        return [call for call in calls if '--model' not in call['args']]

    def test_default_batch_keeps_the_code_review_command_and_classifier(self):
        result = self.run_batch(level='high')
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.review_calls()
        self.assertEqual(sorted(call['args'][1] for call in calls), ['/code-review high 1', '/code-review high 2'])
        for call in calls:
            self.assertIn('--disallowed-tools', call['args'])
            instructions = call['args'][call['args'].index('--append-system-prompt') + 1]
            self.assertIn('Do not edit source files', instructions)
            self.assertFalse(Path(call['cwd']).exists(), 'The isolated review worktree must be cleaned up')
        self.assertEqual(len(self.calls.read_text(encoding='utf-8').splitlines()), 4)
        self.assertTrue((self.directory / 'batch' / 'index.html').is_file())

    def test_selected_skill_reaches_every_pr_and_is_recorded_in_verdicts(self):
        result = self.run_batch('--review-skill', '/deep-review', level='high')
        self.assertEqual(result.returncode, 0, result.stderr)
        prompts = sorted(call['args'][1] for call in self.review_calls())
        self.assertEqual(prompts, [
            '/deep-review https://github.com/ExampleOrg/ExampleRepo/pull/1',
            '/deep-review https://github.com/ExampleOrg/OtherRepo/pull/2',
        ])
        for number, repo in [(1, 'ExampleRepo'), (2, 'OtherRepo')]:
            fields = renderer.parse_verdict(self.directory / 'batch' / f'{repo}-{number}.verdict')
            self.assertEqual(fields['REVIEW_SKILL'], 'deep-review')
            self.assertEqual(fields['VERDICT'], 'READY_TO_MERGE')

    def test_other_review_skills_receive_the_pr_url_and_read_only_constraints(self):
        result = self.run_batch('--review-skill', 'example:deep-review', pairs=('ExampleRepo', '1'))
        self.assertEqual(result.returncode, 0, result.stderr)
        args = self.review_calls()[0]['args']
        self.assertEqual(args[1], '/example:deep-review https://github.com/ExampleOrg/ExampleRepo/pull/1')
        instructions = args[args.index('--append-system-prompt') + 1]
        self.assertIn('read-only', instructions)
        self.assertIn('Do not edit source files', instructions)
        self.assertIn('do not substitute another review', instructions)

    def test_missing_or_invalid_skill_is_rejected_before_starting_a_batch(self):
        for options in [('--review-skill',), ('--review-skill', ''), ('--review-skill', 'deep-review --apply')]:
            with self.subTest(options=options):
                result = self.run_batch(*options, pairs=())
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertFalse((self.directory / 'batch').exists())
                self.assertFalse(self.calls.exists())

    def test_failed_custom_review_with_output_is_not_classified_as_ready(self):
        self.env['TEST_REVIEW_EXIT'] = '1'
        result = self.run_batch('--review-skill', 'unavailable-review', pairs=('ExampleRepo', '1'))
        self.assertEqual(result.returncode, 0, result.stderr)
        fields = renderer.parse_verdict(self.directory / 'batch' / 'ExampleRepo-1.verdict')
        self.assertEqual(fields['VERDICT'], 'NEEDS_HUMAN')
        self.assertIn('exited 1', fields['ONE_LINER'])
        self.assertEqual(len(self.calls.read_text(encoding='utf-8').splitlines()), 1,
                         'A failed review must not reach the ready-to-merge classifier')


if __name__ == '__main__':
    unittest.main(verbosity=2)
