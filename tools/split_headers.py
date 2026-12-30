"""Filter the C++ compiler sysroot before publishing the platform-only pack."""
import gzip
from pathlib import PurePosixPath
import struct


def records(data):
    blob = gzip.decompress(data)
    pos = 0
    seen = set()
    while pos < len(blob):
        length, size = struct.unpack_from('<II', blob, pos)
        pos += 8
        name = blob[pos:pos + length].decode('utf-8')
        pos += length
        path = PurePosixPath(name)
        if (not name or path.is_absolute() or '..' in path.parts or
                str(path) != name or '\\' in name or name in seen or pos + size > len(blob)):
            raise ValueError(f'invalid compiler header record {name!r}')
        seen.add(name)
        yield name, blob[pos:pos + size]
        pos += size


def split(data):
    """Preserve toolchain, standard library and platform API files only."""
    output = bytearray()
    for name, payload in records(data):
        if (name.startswith('include/services/') or
                name in {'include/psibase/TokenName.hpp', 'include/psibase/TokenNumbers.hpp',
                         'include/psibase/package.hpp'}):
            continue
        path = name.encode('utf-8')
        output += struct.pack('<II', len(path), len(payload)) + path + payload
    # Normalize gzip's platform byte for identical packaging across hosts.
    packed = gzip.compress(output, compresslevel=9, mtime=0)
    return packed[:9] + b'\xff' + packed[10:]
