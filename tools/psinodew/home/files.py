"""Read-only provider for public site chunks from the local boot kit.

This is an untrusted transport. The chain supplies file names, MIME types,
encoding and content IDs. The browser verifies every chunk against its ID.
"""
import base64
import hashlib
from pathlib import Path
from zipfile import ZipFile


LEAF = 1 << 20


def raw_cid(data):
    # CIDv1, raw, sha2-256, 32-byte digest
    content = b'\x01\x55\x12\x20' + hashlib.sha256(data).digest()
    return 'b' + base64.b32encode(content).decode('ascii').rstrip('=').lower()


class SiteChunks:
    """Only public site files, no URL-controlled paths or archive extraction.

    `folders`: plain folders of this computer whose files the captured chain
    holds besides its packages' sites (a folder somebody stored in an
    account's files before the capture). Every regular file under one is
    cut as the chain cuts it; a link is not followed. The chain names what
    it wants by CID, so a file the chain does not hold is never asked for.
    """

    def __init__(self, packages, folders=()):
        self._chunks = {}
        for path in sorted(Path(packages).glob('*.psi')):
            with ZipFile(path) as package:
                for file in package.infolist():
                    if file.is_dir() or not file.filename.startswith('site/'):
                        continue
                    with package.open(file) as stream:
                        while True:
                            block = stream.read(LEAF)
                            if block or not file.file_size:
                                self._chunks.setdefault(raw_cid(block), block)
                            if len(block) < LEAF:
                                break
        for folder in folders:
            folder = Path(folder)
            if folder.is_symlink() or not folder.is_dir():
                raise ValueError(f"Not a folder: {folder}")
            for path in sorted(folder.rglob('*')):
                if path.is_symlink() or not path.is_file():
                    continue
                size = path.stat().st_size
                with path.open('rb') as stream:
                    while True:
                        block = stream.read(LEAF)
                        if block or not size:
                            self._chunks.setdefault(raw_cid(block), block)
                        if len(block) < LEAF:
                            break

    def get(self, cid):
        """Return the exact raw block, including b'' for a zero-length file."""
        return self._chunks.get(cid)

    def items(self):
        """Iterate public raw blocks for the offline export."""
        return self._chunks.items()
