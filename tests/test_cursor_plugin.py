"""Offline content and safety checks for a Cursor marketplace export."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = 'engineering-agent-kit'
SKILL_FILES = ('SKILL.md', 'references/evidence.md', 'references/handoffs.md')
READERS = {'delivery-planner', 'delivery-tech-lead', 'delivery-reviewer'}
WRITERS = {'delivery-tester', 'delivery-implementer'}


def export(destination: Path, root: Path = ROOT) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(root / 'scripts/render_cursor_plugin.py'), '--output', str(destination)],
        cwd=root, text=True, capture_output=True, check=False,
    )


def contents(root: Path) -> dict[str, bytes]:
    return {
        file.relative_to(root).as_posix(): file.read_bytes()
        for file in root.rglob('*') if file.is_file()
    }


class CursorPluginTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name)

    def test_export_is_reproducible_and_contains_only_the_plugin_payload(self):
        first = self.base / 'first'
        second = self.base / 'second'
        result = export(first)
        self.assertEqual(result.returncode, 0, result.stderr)

        checkout = self.copy_checkout('copy')
        decoy = checkout / 'skills/software-delivery/references/local-notes.md'
        decoy.write_bytes(b'local workspace content outside the canonical payload')
        result = export(second, root=checkout)
        self.assertEqual(result.returncode, 0, result.stderr)

        exported = contents(first)
        self.assertEqual(exported, contents(second))
        skill_path = 'skills/software-delivery/'
        expected = {
            '.cursor-plugin/marketplace.json',
            f'{PLUGIN}/.cursor-plugin/plugin.json',
            f'{PLUGIN}/LICENSE',
            *(f'{PLUGIN}/{skill_path}{name}' for name in SKILL_FILES),
            *(f'{PLUGIN}/agents/{name}.md' for name in READERS | WRITERS),
        }
        self.assertEqual(exported.keys(), expected)
        for name in SKILL_FILES:
            self.assertEqual(exported[f'{PLUGIN}/{skill_path}{name}'], (ROOT / skill_path / name).read_bytes())
        self.assertEqual(exported[f'{PLUGIN}/LICENSE'], (ROOT / 'LICENSE').read_bytes())

        marketplace = json.loads(exported['.cursor-plugin/marketplace.json'])
        self.assertTrue(marketplace['name'])
        self.assertTrue(marketplace['owner']['name'])
        self.assertNotIn('pluginRoot', marketplace.get('metadata', {}))
        self.assertEqual(len(marketplace['plugins']), 1)
        entry = marketplace['plugins'][0]
        self.assertEqual(entry['name'], PLUGIN)
        self.assertEqual(entry['source'], PLUGIN)

        manifest = json.loads(exported[f'{entry["source"]}/.cursor-plugin/plugin.json'])
        metadata = json.loads((ROOT / 'package.json').read_bytes())
        for key in ('name', 'description', 'version', 'license'):
            self.assertEqual(manifest[key], metadata[key])
        for component in ('skills', 'agents'):
            if component in manifest:
                self.assertIn(manifest[component], (component, f'./{component}', f'./{component}/'))
        self.assertTrue({'mcpServers', 'hooks', 'variables'}.isdisjoint(manifest))

        roles = json.loads((ROOT / 'agents/roles.json').read_bytes())
        for name in READERS | WRITERS:
            with self.subTest(role=name):
                rendered = exported[f'{PLUGIN}/agents/{name}.md'].decode('utf-8')
                self.assertTrue(rendered.startswith('---\n'))
                _, header, body = rendered.split('---\n', 2)
                fields = dict(line.split(': ', 1) for line in header.splitlines())
                self.assertEqual(fields['name'], name)
                self.assertEqual(json.loads(fields['description']), roles[name]['description'])
                self.assertTrue(body.rstrip().endswith((ROOT / f'agents/{name}.md').read_text(encoding='utf-8').rstrip()))
                if name in READERS:
                    self.assertEqual(fields.get('permissionMode'), 'readonly')
                else:
                    self.assertNotIn('permissionMode', fields)

    def test_existing_destinations_are_preserved(self):
        existing_directory = self.base / 'existing-directory'
        existing_directory.mkdir()
        (existing_directory / 'sentinel').write_bytes(b'directory content')
        existing_file = self.base / 'existing-file'
        existing_file.write_bytes(b'file content')
        for destination in (existing_directory, existing_file):
            with self.subTest(destination=destination.name):
                result = export(destination)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn(destination.name, result.stderr)
        self.assertEqual(contents(existing_directory), {'sentinel': b'directory content'})
        self.assertEqual(existing_file.read_bytes(), b'file content')

    def test_dangling_output_symlink_is_preserved(self):
        destination = self.base / 'destination'
        missing = self.base / 'missing'
        self.make_symlink(destination, missing, is_directory=True)
        result = export(destination)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(destination.name, result.stderr)
        self.assertEqual(destination.readlink(), missing)
        self.assertFalse(missing.exists())

    def test_rejects_symlinked_canonical_payload_files_and_directories(self):
        for index, source in enumerate(('skills/software-delivery/references', 'agents/delivery-reviewer.md')):
            with self.subTest(source=source):
                repo = self.copy_checkout(f'checkout-{index}')
                original = repo / source
                is_directory = original.is_dir()
                target = repo / 'outside-payload'
                original.rename(target)
                self.make_symlink(original, target, is_directory=is_directory)
                destination = self.base / f'destination-{index}'
                result = export(destination, root=repo)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn('symlink', result.stderr.lower())
                self.assertFalse(destination.exists())

    def copy_checkout(self, name: str) -> Path:
        repo = self.base / name
        repo.mkdir()
        for folder in ('scripts', 'skills', 'agents'):
            shutil.copytree(ROOT / folder, repo / folder)
        for file in ('package.json', 'LICENSE'):
            shutil.copyfile(ROOT / file, repo / file)
        return repo

    def make_symlink(self, link: Path, target: Path, *, is_directory: bool):
        try:
            link.symlink_to(target, target_is_directory=is_directory)
        except (NotImplementedError, OSError) as exc:
            self.skipTest(f'Symlink creation unavailable: {exc}')
