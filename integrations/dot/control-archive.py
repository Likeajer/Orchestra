"""Bounded source-only ZIP transfer for the isolated Dot workspace."""

import json
import hashlib
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import sys
import tempfile
import unicodedata
import zipfile
import zlib


MAX_ARCHIVE = 25 * 1024 * 1024
MAX_TOTAL = 64 * 1024 * 1024
MAX_FILE = 8 * 1024 * 1024
MAX_ENTRIES = 4096
MAX_RATIO = 250
MAX_TOTAL_RATIO = 200
MAX_CENTRAL = 4 * 1024 * 1024
SOURCE_EXTENSIONS = frozenset("""
.py .pyi .js .mjs .cjs .jsx .ts .tsx .mts .cts .json .jsonc .md .mdx .rst .txt
.html .htm .css .scss .sass .less .vue .svelte .astro .toml .yaml .yml .xml .csv
.sql .rs .go .c .h .cc .cpp .cxx .hh .hpp .hxx .cs .java .kt .kts .rb .php
.swift .lua .r .sh .bash .zsh .fish .ps1 .psm1 .bat .cmd .ini .cfg .conf .config
.lock .gradle .groovy .proto .graphql .gql .cmake .mk .dart .scala .sbt .ipynb
.asm .s .tex .map .properties .csproj .sln .fs .fsx .vb .nim .zig .ex .exs .erl
.hrl .clj .cljs .cljc .edn .hs .ml .mli .m .mm .pl .pm .psd1 .xaml .svg
""".split())
SOURCE_NAMES = frozenset("""
makefile gnumakefile dockerfile containerfile gemfile rakefile procfile
license licence copying notice readme changelog authors contributors
justfile cmakelists.txt
""".split())
HIDDEN_FILES = frozenset("""
.gitignore .gitattributes .gitmodules .editorconfig .npmignore .prettierrc
.prettierrc.json .prettierrc.yaml .prettierrc.yml .prettierignore
.eslintrc .eslintrc.json .eslintrc.yml .eslintrc.yaml .eslintignore
.stylelintrc .stylelintrc.json .stylelintrc.yml .stylelintrc.yaml
.dockerignore .babelrc .babelrc.json .browserslistrc .gitkeep
""".split())
STATIC_EXTENSIONS = frozenset(('.pdf', '.png'))
MANIFEST_NAME = 'sha256sums'
RESERVED = re.compile(r"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[1-9]|LPT[1-9])$", re.I)
CREDENTIAL_NAME = re.compile(r"(?:^auth\.(?:json|toml|txt|ya?ml|ini|db)$|(?:^|[._-])(?:credentials?|secrets?|passwords?|passwd|api[-_]?keys?|private[-_]?keys?|access[-_]?tokens?|refresh[-_]?tokens?)(?:[._-]|$)|^id_(?:rsa|ed25519)|^node_modules$)", re.I)
CREDENTIAL_TEXT = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b", re.I)


class ArchiveError(ValueError):
    """Only fixed, non-sensitive failure reasons cross the process boundary."""


def require(condition, code):
    if not condition:
        raise ArchiveError(code)


def folded(value):
    """Use a conservative Unicode/Windows-equivalent collision key."""
    return unicodedata.normalize('NFKC', value).upper().casefold()


def safe_spelling(spelling, allow_short=False):
    require(spelling not in ('.', '..') and not spelling.startswith(' ') and not spelling.endswith((' ', '.')), 'invalid_relative_path')
    require(not re.search(r'[<>:"\\|?*/\x00-\x1f\x7f]', spelling) and not any(unicodedata.category(char) in ('Cc', 'Cf') for char in spelling), 'invalid_relative_path')
    require(not RESERVED.match(spelling.split('.')[0].rstrip(' .')) and (allow_short or not re.search(r'~[0-9]+', spelling)), 'reserved_path')


def validate_path(value, directory=False):
    """Validate a relative ZIP/project path without consulting the filesystem."""
    require(isinstance(value, str) and 0 < len(value.encode('utf-16-le')) <= 480, 'invalid_relative_path')
    parts = value.split('/')
    require(len(parts) <= 32, 'invalid_relative_path')
    for index, part in enumerate(parts):
        normalized = unicodedata.normalize('NFKC', part)
        require(part and len(part.encode('utf-16-le')) <= 240, 'invalid_relative_path')
        for spelling in (part, normalized):
            safe_spelling(spelling)
            require(not CREDENTIAL_NAME.search(spelling), 'credential_path_denied')
        is_file = index == len(parts) - 1 and not directory
        name = normalized.casefold()
        if part.startswith('.') or normalized.startswith('.'):
            require(is_file and name in HIDDEN_FILES, 'hidden_path_denied')
    if not directory:
        name = unicodedata.normalize('NFKC', parts[-1]).casefold()
        require(name == MANIFEST_NAME or name in SOURCE_NAMES or name in HIDDEN_FILES or
                Path(name).suffix in SOURCE_EXTENSIONS | STATIC_EXTENSIONS, 'unsupported_source_type')
    return tuple(parts)


def linklike(info):
    """Reject Windows junctions/reparse points as well as POSIX symlinks."""
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, 'st_file_attributes', 0) & 0x400)


def same_file(first, second):
    return (first.st_dev, first.st_ino) == (second.st_dev, second.st_ino)


def absolute_path(value, exists):
    """All ancestors must be actual directories, including the target parent."""
    path = Path(value)
    require(path.is_absolute() and '..' not in path.parts, 'absolute_path_required')
    if os.name == 'nt':
        require(bool(re.fullmatch(r'[A-Za-z]:', path.drive)), 'local_path_required')
    for part in path.parts[1:]:
        # The OS TEMP variable itself may use an existing DOS short alias.
        # Resolve verified ancestors to their canonical names before use.
        safe_spelling(part, allow_short=True)
        safe_spelling(unicodedata.normalize('NFKC', part), allow_short=True)
    for ancestor in reversed(path.parents):
        info = ancestor.lstat()
        require(stat.S_ISDIR(info.st_mode) and not linklike(info), 'unsafe_ancestor')
    if exists:
        info = path.lstat()
        require(not linklike(info), 'unsafe_target')
        path = path.resolve(strict=True)
    else:
        require(not os.path.lexists(path), 'target_exists')
        path = path.parent.resolve(strict=True) / path.name
    for part in path.parts[1:]:
        safe_spelling(part)
        safe_spelling(unicodedata.normalize('NFKC', part))
    return path


def read_regular(path, limit):
    """Open a single-link file and verify the opened handle before reading."""
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode) and not linklike(before) and before.st_nlink == 1, 'unsafe_file')
    require(before.st_size <= limit, 'file_too_large')
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
    with os.fdopen(os.open(path, flags), 'rb') as handle:
        actual = os.fstat(handle.fileno())
        current = path.lstat()
        require(stat.S_ISREG(actual.st_mode) and actual.st_nlink == 1 and not linklike(current) and same_file(actual, current) and same_file(actual, before), 'unsafe_file')
        data = handle.read(limit + 1)
        require(len(data) <= limit and len(data) == actual.st_size, 'file_changed')
    return data


def check_text(data):
    """Only text source material; reject obvious secret keys and binary files."""
    encoding = 'utf-16' if data.startswith((b'\xff\xfe', b'\xfe\xff')) else 'utf-8-sig'
    try:
        text = data.decode(encoding, errors='strict')
    except UnicodeError as error:
        raise ArchiveError('unsupported_source_encoding') from error
    require(not re.search(r'[\x00-\x08\x0b\x0e-\x1f\x7f]', text), 'binary_source_denied')
    require(not CREDENTIAL_TEXT.search(text), 'credential_content_denied')


def check_material(parts, data):
    """Preserve document/image bytes only; no decoding, rendering or execution."""
    name = unicodedata.normalize('NFKC', parts[-1]).casefold()
    suffix = Path(name).suffix
    if suffix == '.pdf':
        require(bool(re.match(rb'%PDF-[12]\.[0-9](?:\r|\n|\s)', data)), 'invalid_pdf_signature')
    elif suffix == '.png':
        require(data.startswith(b'\x89PNG\r\n\x1a\n') and len(data) >= 24 and data[8:16] == b'\x00\x00\x00\x0dIHDR', 'invalid_png_signature')
    else:
        check_text(data)


def manifest_scope(paths, entries=None):
    """Only the package root or its sole enclosing directory owns a manifest."""
    manifests = [parts for parts in paths if folded(parts[-1]) == MANIFEST_NAME]
    require(len(manifests) <= 1, 'ambiguous_sha256_manifest')
    if not manifests:
        return None
    manifest = manifests[0]
    require(len(manifest) == 1 or len(manifest) == 2 and all(parts[0] == manifest[0] for parts in (entries if entries is not None else paths)), 'invalid_sha256_manifest_scope')
    return manifest


def verify_manifest(manifest, content, digests):
    """Verify only the exact files listed by the original GNU SHA256SUMS."""
    try:
        text = content.decode('utf-8-sig', errors='strict')
    except UnicodeError as error:
        raise ArchiveError('invalid_sha256_manifest') from error
    seen = set()
    for line in text.splitlines():
        if not line:
            continue
        match = re.fullmatch(r'([0-9a-fA-F]{64}) [ *](.+)', line)
        require(match is not None, 'invalid_sha256_manifest')
        relative = validate_path(match.group(2))
        target = manifest[:-1] + relative
        key = tuple(map(folded, target))
        require(key not in seen and target != manifest and target in digests, 'invalid_sha256_manifest_entry')
        require(digests[target] == match.group(1).lower(), 'sha256_manifest_mismatch')
        seen.add(key)
    require(seen, 'invalid_sha256_manifest')


class Namespace:
    """Track implicit and explicit directories, case collisions and duplicates."""

    def __init__(self):
        self.entries = {}

    def add(self, parts, directory):
        for index in range(1, len(parts) + 1):
            prefix = parts[:index]
            key = tuple(map(folded, prefix))
            last = index == len(parts)
            kind = 'directory' if not last or directory else 'file'
            prior = self.entries.get(key)
            if prior:
                require(prior[:2] == (prefix, kind) and not (last and prior[2]), 'duplicate_or_colliding_path')
            self.entries[key] = (prefix, kind, last or bool(prior and prior[2]))
        require(len(self.entries) <= MAX_ENTRIES, 'too_many_entries')


def central_count(data):
    """Bound central-directory parsing before ZipFile creates Python objects."""
    end = data.rfind(b'PK\x05\x06', max(0, len(data) - 65557))
    require(end >= 0 and len(data) >= end + 22, 'invalid_zip_directory')
    _, disk, central_disk, disk_count, count, size, offset, comment = struct.unpack_from('<4s4H2LH', data, end)
    require(disk == central_disk == 0 and count == disk_count and end + 22 + comment == len(data), 'invalid_zip_directory')
    require(0 < count <= MAX_ENTRIES and size <= MAX_CENTRAL and offset + size == end, 'invalid_zip_directory')
    position = offset
    parsed = 0
    while position < end:
        require(position + 46 <= end and data[position:position + 4] == b'PK\x01\x02', 'invalid_zip_directory')
        name, extra, note = struct.unpack_from('<HHH', data, position + 28)
        position += 46 + name + extra + note
        parsed += 1
        require(position <= end and parsed <= count, 'invalid_zip_directory')
    require(position == end and parsed == count, 'invalid_zip_directory')
    return count, offset


def check_extra(extra):
    # Ignore common timestamp/UID metadata. Unix link and unknown extension
    # records are refused rather than interpreted as alternative file identities.
    while extra:
        require(len(extra) >= 4, 'unsupported_zip_metadata')
        tag, size = struct.unpack_from('<HH', extra)
        require(tag in (0x0001, 0x000A, 0x5455, 0x5855, 0x7875) and size <= len(extra) - 4, 'unsupported_zip_metadata')
        extra = extra[4 + size:]


def archive_plan(archive, count, offset):
    """Validate every central entry before creating a workspace."""
    infos = archive.infolist()
    require(len(infos) == count and archive.start_dir == offset, 'invalid_zip_directory')
    namespace = Namespace()
    plan = []
    total = compressed = files = 0
    for info in infos:
        original = info.orig_filename
        directory = original.endswith('/')
        parts = validate_path(original[:-1] if directory else original, directory)
        namespace.add(parts, directory)
        mode = stat.S_IFMT(info.external_attr >> 16)
        require(mode in (0, stat.S_IFDIR if directory else stat.S_IFREG), 'special_zip_entry')
        require(not info.external_attr & (0x0400 | 0x0040) and (directory or not info.external_attr & 0x10), 'special_zip_entry')
        check_extra(info.extra)
        require(not info.flag_bits & (1 | 0x40 | 0x2000) and info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED), 'unsupported_zip_encoding')
        require(0 <= info.file_size <= MAX_FILE and (not directory or info.file_size == 0), 'file_too_large')
        require(info.file_size <= max(1, info.compress_size) * MAX_RATIO, 'compression_ratio_exceeded')
        total += info.file_size
        compressed += info.compress_size
        files += not directory
        require(total <= MAX_TOTAL, 'archive_too_large')
        plan.append((info, parts, directory))
    require(files > 0 and total <= max(1, compressed) * MAX_TOTAL_RATIO, 'archive_ratio_or_empty')
    return plan, files, total


def remove_created(path, identity, directory):
    # Clean up only this call's newly-created entry. Never remove an existing
    # or substituted directory, even if a caller supplies a conflicting path.
    try:
        current = absolute_path(path, True).lstat()
        if same_file(current, identity) and not linklike(current):
            if directory:
                shutil.rmtree(path)
            else:
                path.unlink()
    except (OSError, ArchiveError):
        pass


def extract_archive(zip_file, workspace):
    """Write the verified archive to an exclusively created workspace."""
    import io

    source = absolute_path(zip_file, True)
    target = absolute_path(workspace, False)
    data = read_regular(source, MAX_ARCHIVE)
    count, offset = central_count(data)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        plan, files, total = archive_plan(archive, count, offset)
        manifest = manifest_scope([parts for _, parts, directory in plan if not directory], [parts for _, parts, _ in plan])
        manifest_content = None
        digests = {}
        # Windows rename does not replace an existing directory. A uniquely
        # named sibling remains unpublished even if the worker is terminated.
        if os.name == 'nt':
            workspace_stage = Path(tempfile.mkdtemp(prefix='.dot-extract-', dir=target.parent))
        else:
            workspace_stage = target
            workspace_stage.mkdir(exist_ok=False)
        identity = workspace_stage.lstat()
        try:
            for info, parts, directory in plan:
                destination = workspace_stage.joinpath(*parts)
                with archive.open(info) as entry:
                    content = entry.read(MAX_FILE + 1)
                require(len(content) == info.file_size, 'zip_size_mismatch')
                if directory:
                    destination.mkdir(parents=True, exist_ok=True)
                    absolute_path(destination, True)
                    continue
                check_material(parts, content)
                if manifest:
                    if parts == manifest:
                        manifest_content = content
                    digests[parts] = hashlib.sha256(content).hexdigest()
                destination.parent.mkdir(parents=True, exist_ok=True)
                absolute_path(destination, False)
                with destination.open('xb') as output:
                    output.write(content)
            if manifest:
                verify_manifest(manifest, manifest_content, digests)
            if os.name == 'nt':
                absolute_path(target, False)
                workspace_stage.rename(target)
        except BaseException:
            remove_created(workspace_stage, identity, True)
            raise
    return {'files': files, 'bytes': total}


def workspace_plan(root):
    """Enumerate only directories and single-link ordinary project files."""
    namespace = Namespace()
    pending = [(root, (), root.lstat())]
    plan = []
    total = 0
    while pending:
        directory, prefix, identity = pending.pop()
        current = absolute_path(directory, True).lstat()
        require(stat.S_ISDIR(current.st_mode) and same_file(current, identity), 'file_changed')
        with os.scandir(directory) as entries:
            for entry in entries:
                # Windows DirEntry.stat omits inode and link counts. Use the
                # full lstat result for identity and hard-link validation.
                entry_path = Path(entry.path)
                info = entry_path.lstat()
                is_directory = stat.S_ISDIR(info.st_mode)
                require(not linklike(info) and (is_directory or stat.S_ISREG(info.st_mode) and info.st_nlink == 1), 'unsafe_file')
                parts = prefix + (entry.name,)
                validate_path('/'.join(parts), is_directory)
                namespace.add(parts, is_directory)
                if is_directory:
                    pending.append((entry_path, parts, info))
                else:
                    require(info.st_size <= MAX_FILE, 'file_too_large')
                    total += info.st_size
                    require(total <= MAX_TOTAL, 'archive_too_large')
                    plan.append((parts, info))
    require(plan, 'archive_ratio_or_empty')
    return plan


def pack_archive(workspace, destination):
    """Create a fresh ZIP from the same source-only path and size boundary."""
    root = absolute_path(workspace, True)
    require(stat.S_ISDIR(root.lstat().st_mode), 'directory_required')
    target = absolute_path(destination, False)
    require(root not in target.parents, 'destination_inside_workspace')
    plan = workspace_plan(root)
    # Preserve the imported manifest bytes and scope. Generated source may be
    # unlisted; original material checksums are verified on import only.
    manifest_scope([parts for parts, _ in plan])
    total = compressed = 0
    descriptor, name = tempfile.mkstemp(prefix='.dot-pack-', dir=target.parent)
    staging = Path(name)
    identity = staging.lstat()
    linked = False
    try:
        with os.fdopen(descriptor, 'wb') as output:
            with zipfile.ZipFile(output, 'w', allowZip64=False) as archive:
                for parts, initial in sorted(plan, key=lambda item: item[0]):
                    path = absolute_path(root.joinpath(*parts), True)
                    require(same_file(path.lstat(), initial), 'file_changed')
                    content = read_regular(path, MAX_FILE)
                    check_material(parts, content)
                    total += len(content)
                    require(total <= MAX_TOTAL, 'archive_too_large')
                    name = '/'.join(parts)
                    # Store highly compressible files verbatim so an exported
                    # ZIP satisfies the same compression-bomb admission rule.
                    estimate = len(zlib.compress(content))
                    method = zipfile.ZIP_STORED if len(content) > max(1, estimate - 6) * MAX_TOTAL_RATIO else zipfile.ZIP_DEFLATED
                    archive.writestr(name, content, compress_type=method)
                    entry = archive.getinfo(name)
                    require(entry.file_size <= max(1, entry.compress_size) * MAX_RATIO, 'compression_ratio_exceeded')
                    compressed += entry.compress_size
                    require(output.tell() <= MAX_ARCHIVE, 'archive_too_large')
                require(total <= max(1, compressed) * MAX_TOTAL_RATIO, 'compression_ratio_exceeded')
            require(output.tell() <= MAX_ARCHIVE, 'archive_too_large')
        absolute_path(target, False)
        if os.name == 'nt':
            staging.rename(target)
        else:
            # Atomic non-replacing publication for regular files, then drop
            # the temporary name so the exported file has a single link.
            os.link(staging, target)
            linked = True
            staging.unlink()
    except BaseException:
        if linked:
            remove_created(target, identity, False)
        remove_created(staging, identity, False)
        raise
    return {'files': len(plan), 'bytes': total}


def main():
    try:
        mode, first, second = sys.argv[1:]
        require(mode in ('extract', 'pack'), 'invalid_operation')
        result = extract_archive(first, second) if mode == 'extract' else pack_archive(first, second)
        print(json.dumps(result))
    except ArchiveError as error:
        print(json.dumps({'error': str(error)}))
        return 1
    except (OSError, ValueError, zipfile.BadZipFile, RuntimeError, UnicodeError, NotImplementedError):
        print(json.dumps({'error': 'archive_rejected'}))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
