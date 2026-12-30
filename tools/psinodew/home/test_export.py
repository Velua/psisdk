"""Packaging and isolation tests. Dummy frames exercise framing only."""
import json
from pathlib import Path
import tempfile
import unittest
from zipfile import ZipFile

import export
from files import LEAF, SiteChunks, raw_cid


def frame(i):
    return b'\x04\x00\x00\x00' + i.to_bytes(4, 'little')


class ExportTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = self.root = Path(temp.name)
        (root/'native.json').write_text('{"height": 280,"id":"0000000000000000000000000000000000000000000000000000000000000000"}')
        (root/'files.json').write_text('{"attested":{"through":20}}')
        (root/'proof.bin').write_bytes(b'proof')
        (root/'stream.bin').write_bytes(b'stream')
        (root/'headers.bin').write_bytes(b''.join(map(frame, range(21,282))))
        (root/'delta.bin').write_bytes(b''.join(map(frame, range(21,281))))

    def test_ranges(self):
        parts = export.sync_files(self.root)
        self.assertEqual(json.loads(parts['status']), {'height':281})
        self.assertEqual(parts['proof/281'], b'proof')
        self.assertEqual(parts['stream/20'], b'stream')
        self.assertEqual(parts['headers/21/1'], frame(21))
        self.assertEqual(parts['headers/22/256'] + parts['headers/278/4'],
                         (self.root/'headers.bin').read_bytes()[8:])
        self.assertEqual(parts['delta/21/256'] + parts['delta/277/4'],
                         (self.root/'delta.bin').read_bytes())

    def test_truncated_or_extra_capture(self):
        for invalid in [frame(1)[:-1], frame(1)*2, b'\x00'*4, b'']:
            with self.assertRaises(ValueError):
                export.frames(invalid,1)

    def test_public_files_only(self):
        first = b'z'*LEAF
        with ZipFile(self.root/'public.psi','w') as package:
            package.writestr('service/app.wasm',b'private')
            package.writestr('site/data.bin',first+b'last')
            package.writestr('site/duplicate',first)
            package.writestr('site/empty',b'')
        self.assertEqual(dict(SiteChunks(self.root).items()),
                         {raw_cid(b):b for b in [first,b'last',b'']})

    def test_roots_manifest_and_repeat(self):
        root=self.root
        with ZipFile(root/'test.psi','w') as package:
            package.writestr('site/home/index.html',b'fixture')
        (root/'worker.js').write_bytes(b'')
        (root/'test-host.js').write_bytes(b'fixture')
        (root/'assets.mjs').write_bytes(b'export {serveSite};')
        (root/'psinodew.wasm').write_bytes(b'fixture')
        (root/'pwa').mkdir()
        for size in (192,512):
            (root/'pwa'/f'icon-{size}.png').write_bytes(b'fixture')
        pin=root/'pin.json'
        pin.write_text(json.dumps({'policy':'a'*64,'chainId':'b'*64}))
        out=root/'export'
        args=(root,root,root,out,'test.example.org',pin)
        first=export.export(*args)
        self.assertEqual(first['files'],first['changed'])
        self.assertEqual(export.export(*args)['changed'],0)
        self.assertTrue((out/'supervisor/_node/test-host.js').is_file())
        self.assertFalse((out/'frame/_node/test-host.js').exists())
        self.assertFalse((out/'home/_node/test-host.js').exists())
        self.assertFalse((out/'frame/sync/status').exists())
        self.assertTrue((out/'home/sync/status').is_file())
        manifest=json.loads((out/'home/_node/manifest.webmanifest').read_text())
        self.assertEqual(manifest['display'],'standalone')
        for icon in manifest['icons']:
            self.assertTrue((out/'home'/icon['src'].lstrip('/')).is_file())
        self.assertEqual(manifest['start_url'],'/_node/install')
        (root/'test-host.js').unlink()
        with self.assertRaises(FileNotFoundError):
            export.export(*args)
        self.assertTrue((out/'supervisor/_node/test-host.js').exists())


if __name__=='__main__':
    unittest.main()
