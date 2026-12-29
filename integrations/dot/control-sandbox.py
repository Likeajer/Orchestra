"""Run a fixed test template through the pinned native Windows MXC helper."""
import argparse
import ctypes as C
from ctypes import wintypes as W
import hashlib
import json
import msvcrt
import os
from pathlib import Path
import re
import runpy
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time


REPO = Path(__file__).resolve().parents[2]
_tools = runpy.run_path(str(Path(__file__).with_name("control-local.py")))
NODE, HOST, NODE_SHA256, HOST_SHA256 = (_tools[key] for key in ("NODE", "HOST", "NODE_SHA256", "HOST_SHA256"))
WIN = Path(os.environ["SystemRoot"])
NATIVE = runpy.run_path(str(REPO / "scripts/orchestra-win32-container.py"))
api, kernel, ptr, size = (NATIVE[name] for name in ("api", "kernel", "ptr", "size"))
check = NATIVE["check"]
MAX_BYTES = 20 * 1024 * 1024
MAX_FILES = 512
MAX_OUTPUT = 32 * 1024
TIMEOUT_MS = 15000
FILE_EXTENSIONS = {".js", ".mjs", ".cjs", ".json", ".csv", ".txt"}
IGNORED_MATERIAL_EXTENSIONS = {".pdf", ".png", ".md"}
TEMPLATES = {"node-test": ["--test", "--test-isolation=none"]}
REPORTER = Path(__file__).with_name("control-sandbox-reporter.mjs")


class Refused(Exception):
    """A bounded machine-readable refusal; never expose host paths or raw native errors."""


class BasicLimit(C.Structure):
    _fields_ = [("perProcessTime", C.c_longlong), ("perJobTime", C.c_longlong), ("flags", W.DWORD),
                ("minWorkingSet", size), ("maxWorkingSet", size), ("activeProcesses", W.DWORD),
                ("affinity", size), ("priority", W.DWORD), ("scheduling", W.DWORD)]


class IoCounters(C.Structure):
    _fields_ = [(field, C.c_ulonglong) for field in ("readOps", "writeOps", "otherOps", "readBytes", "writeBytes", "otherBytes")]


class ExtendedLimit(C.Structure):
    _fields_ = [("basic", BasicLimit), ("io", IoCounters), ("processMemory", size), ("jobMemory", size),
                ("peakProcessMemory", size), ("peakJobMemory", size)]


create_job = api(kernel, "CreateJobObjectW", W.HANDLE, ptr, W.LPCWSTR)
set_job = api(kernel, "SetInformationJobObject", W.BOOL, W.HANDLE, C.c_int, ptr, W.DWORD)
assign_job = api(kernel, "AssignProcessToJobObject", W.BOOL, W.HANDLE, W.HANDLE)
terminate_job = api(kernel, "TerminateJobObject", W.BOOL, W.HANDLE, W.UINT)


def ordinary(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if (not kind(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or (not directory and info.st_nlink != 1)):
        raise Refused("UNSAFE_PROJECT_ENTRY")
    return info


def stage_project(source, destination):
    """Copy bounded plain source files; never grant the uploaded directory to the test process."""
    if not source.is_absolute() or source.resolve() != source or source == Path(source.anchor):
        raise Refused("INVALID_PROJECT")
    for ancestor in (source, *source.parents):
        ordinary(ancestor, directory=True)
    total = files = entries = 0
    destination.mkdir()
    pending = [(source, destination, 0)]
    while pending:
        parent, target, depth = pending.pop()
        if depth > 12:
            raise Refused("PROJECT_LIMIT")
        for child in parent.iterdir():
            entries += 1
            if entries > MAX_FILES * 2 or child.name.startswith(".") or child.name.lower() in ("node_modules", "__pycache__"):
                raise Refused("PROJECT_LIMIT_OR_ENTRY")
            info = child.lstat()
            if stat.S_ISDIR(info.st_mode):
                ordinary(child, directory=True)
                new_dir = target / child.name
                new_dir.mkdir()
                pending.append((child, new_dir, depth + 1))
                continue
            info = ordinary(child)
            # Archive-validated static design materials are never opened or copied into the runner.
            # Keep the ordinary-file check above this branch: an ignored link is still unsafe.
            if child.name.lower() == "sha256sums" or child.suffix.lower() in IGNORED_MATERIAL_EXTENSIONS:
                continue
            if child.suffix.lower() not in FILE_EXTENSIONS:
                raise Refused("UNSUPPORTED_PROJECT_ENTRY")
            files += 1
            total += info.st_size
            if files > MAX_FILES or total > MAX_BYTES:
                raise Refused("PROJECT_LIMIT")
            # Read only a bounded regular file, and detect a substitution before retaining it.
            with child.open("rb") as stream:
                actual = os.fstat(stream.fileno())
                if (actual.st_dev, actual.st_ino, actual.st_size, actual.st_nlink) != (info.st_dev, info.st_ino, info.st_size, 1):
                    raise Refused("PROJECT_CHANGED")
                data = stream.read(info.st_size + 1)
            if len(data) != info.st_size or ordinary(child).st_ino != info.st_ino:
                raise Refused("PROJECT_CHANGED")
            try:
                data.decode("utf-8")
            except UnicodeDecodeError:
                raise Refused("INVALID_PROJECT_TEXT") from None
            if b"\0" in data:
                raise Refused("INVALID_PROJECT_TEXT")
            (target / child.name).write_bytes(data)
    if files == 0:
        raise Refused("EMPTY_PROJECT")


def verify_binary(path, expected):
    """The privileged launcher is an exact reviewed local artifact, never an uploaded executable."""
    ordinary(path)
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise Refused("PINNED_RUNTIME_CHANGED")


def mxc_environment(work, runtime, home, command):
    """Exact V9.1 MXC launcher transport, without inherited configuration or fallback."""
    entries = [{"path": {"type": "path", "path": str(path)}, "access": "read"} for path in (work, runtime)]
    permissions = {"type": "managed", "file_system": {"type": "restricted", "entries": entries}, "network": "restricted"}
    payload = json.dumps({"permissions": permissions, "sandbox_policy_cwd": str(work), "managed_network": None,
                          "command": list(map(str, command)), "default_child_env": False}, separators=(",", ":"))
    if len(payload.encode()) > 16384:
        raise Refused("SANDBOX_ARGUMENT_LIMIT")
    return {"SYSTEMROOT": str(WIN), "SystemDrive": WIN.drive, "WINDIR": str(WIN), "CODEX_HOME": str(home),
            **{key: str(home) for key in ("LOCALAPPDATA", "USERPROFILE", "HOME", "APPDATA")},
            "TEMP": str(work), "TMP": str(work), "PATH": str(runtime),
            "CODEX_SANDBOX_LAUNCH_COUNT": "1", "CODEX_SANDBOX_LAUNCH_BYTES": str(len(payload.encode())),
            "CODEX_SANDBOX_LAUNCH_0": payload}


def confined(node, arguments, work, runtime, home, timeout_ms=TIMEOUT_MS):
    """Start only the reviewed MXC launcher, suspended until a bounded kill job owns it."""
    limit = ExtendedLimit()
    limit.basic.flags = 0x2000 | 0x0008 | 0x0100 | 0x0200  # kill on close, one process, memory limits
    limit.basic.activeProcesses = 2  # launcher and test process
    limit.processMemory = 512 * 1024 * 1024
    limit.jobMemory = 1024 * 1024 * 1024
    job = create_job(None, None)
    check(job)
    output = bytearray()
    overflow = threading.Event()
    reader = None
    process = NATIVE["Process"]()
    read_fd = write_fd = input_fd = None
    attributes_initialized = False
    try:
        check(set_job(job, 9, C.byref(limit), C.sizeof(limit)))  # JobObjectExtendedLimitInformation
        read_fd, write_fd = os.pipe()
        input_fd = os.open(os.devnull, os.O_RDONLY | os.O_BINARY)
        os.set_inheritable(write_fd, True)
        os.set_inheritable(input_fd, True)
        stdout, stdin = msvcrt.get_osfhandle(write_fd), msvcrt.get_osfhandle(input_fd)
        handles = (W.HANDLE * 2)(stdout, stdin)
        length = size()
        NATIVE["init"](None, 1, 0, C.byref(length))
        attributes = C.create_string_buffer(length.value)
        check(NATIVE["init"](attributes, 1, 0, C.byref(length)))
        attributes_initialized = True
        check(NATIVE["update"](attributes, 0, 0x00020002, C.byref(handles), C.sizeof(handles), None, None))
        startup = NATIVE["ExtendedStartup"]()
        startup.startup.cb = C.sizeof(startup)
        startup.startup.dwFlags = 0x100  # STARTF_USESTDHANDLES
        startup.startup.hStdInput = stdin
        startup.startup.hStdOutput = stdout
        startup.startup.hStdError = stdout
        startup.attributes = C.cast(attributes, ptr)
        command = C.create_unicode_buffer(subprocess.list2cmdline([str(HOST), "--__codex-windows-mxc", str(home)]))
        env = mxc_environment(work, runtime, home, [node, *arguments])
        environment = C.create_unicode_buffer("\0".join(f"{k}={v}" for k, v in sorted(env.items())) + "\0\0")
        flags = 0x00080000 | 0x08000000 | 0x00000400 | 0x00000004  # extended, hidden, unicode, suspended
        check(NATIVE["create"](str(HOST), command, None, None, True, flags, environment, str(work), C.byref(startup), C.byref(process)))
        check(assign_job(job, process.process))
        os.close(write_fd)
        write_fd = None
        os.close(input_fd)
        input_fd = None

        def collect():
            while True:
                part = os.read(read_fd, 4096)
                if not part:
                    return
                remaining = MAX_OUTPUT - len(output)
                output.extend(part[:remaining])
                if len(part) > remaining:
                    overflow.set()
                    return

        reader = threading.Thread(target=collect, daemon=True)
        reader.start()
        if NATIVE["resume"](process.thread) == 0xffffffff:
            raise C.WinError(C.get_last_error())
        deadline = time.monotonic() + timeout_ms / 1000
        while True:
            waited = NATIVE["wait"](process.process, 50)
            if waited == 0:
                break
            if waited != 0x102:
                raise Refused("SANDBOX_WAIT_FAILED")
            if overflow.is_set() or time.monotonic() >= deadline:
                check(terminate_job(job, 1))
                NATIVE["wait"](process.process, 5000)
                return {"passed": False, "exitCode": None, "output": "OUTPUT_LIMIT" if overflow.is_set() else "TIMEOUT"}
        code = W.DWORD()
        check(NATIVE["exit_code"](process.process, C.byref(code)))
        reader.join(3)
        if reader.is_alive():
            raise Refused("OUTPUT_NOT_SETTLED")
        if overflow.is_set():
            return {"passed": False, "exitCode": None, "output": "OUTPUT_LIMIT"}
        return {"passed": code.value == 0, "exitCode": code.value, "output": output.decode("utf-8", errors="replace")}
    finally:
        if process.process:
            NATIVE["terminate"](process.process, 1)  # also handles failures before job assignment
        NATIVE["close"](job)
        if process.process:
            NATIVE["wait"](process.process, 5000)
            NATIVE["close"](process.process)
            NATIVE["close"](process.thread)
        if attributes_initialized:
            NATIVE["delete"](attributes)
        if reader is not None:
            reader.join(3)
        for fd in (read_fd, write_fd, input_fd):
            if fd is not None:
                os.close(fd)


def effective_probe(node, runtime, work, home, scratch):
    """Prove effective filesystem, network and child isolation before any uploaded tests."""
    private = scratch / "private.txt"
    private.write_text("fixture", encoding="ascii")
    own = runtime / "fixture.txt"
    own.write_text("fixture", encoding="ascii")
    script = runtime / "probe.mjs"
    script.write_text('''import fs from 'node:fs';import net from 'node:net';import cp from 'node:child_process';
const [own,privateFile,port,exe,work]=process.argv.slice(2);
const deniedRead=p=>{try{fs.readFileSync(p);return false}catch(e){return ['EPERM','EACCES','ENOENT'].includes(e.code)}};
const deniedWrite=p=>{try{fs.writeFileSync(p,'bad');return false}catch(e){return ['EPERM','EACCES','ENOENT'].includes(e.code)}};
const blockedNet=await new Promise(resolve=>{const s=net.connect({host:'127.0.0.1',port:Number(port)});s.on('connect',()=>{s.destroy();resolve(false)});s.on('error',()=>resolve(true));s.setTimeout(1000,()=>{s.destroy();resolve(true)})});
const child=cp.spawnSync(exe,['--version'],{timeout:1000});
const childDenied=child.status===null&&['EPERM','EACCES','UNKNOWN'].includes(child.error?.code);
const checks=[fs.readFileSync(own,'utf8')==='fixture',deniedRead(privateFile),deniedWrite(privateFile),deniedWrite(work+'/blocked.txt'),blockedNet,childDenied];
console.log(JSON.stringify(checks));process.exit(checks.every(Boolean)?0:1);
''', encoding="utf-8")
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        result = confined(node, [script, own, private, server.getsockname()[1], node, work], work, runtime, home, 5000)
        server.setblocking(False)
        try:
            connection, _ = server.accept()
        except BlockingIOError:
            connection = None
        if connection:
            connection.close()
            raise Refused("NETWORK_ISOLATION_FAILED")
    if not result["passed"] or json.loads(result["output"].strip()) != [True] * 6:
        raise Refused("SANDBOX_PROBE_FAILED")


def run_tests(source, template):
    if template not in TEMPLATES:
        raise Refused("UNSUPPORTED_TEST_TEMPLATE")
    verify_binary(HOST, HOST_SHA256)
    verify_binary(NODE, NODE_SHA256)
    with tempfile.TemporaryDirectory(prefix="dot-sandbox-") as folder:
        scratch = Path(folder)
        work, runtime, home = scratch / "workspace", scratch / "runtime", scratch / "home"
        stage_project(source, work)
        runtime.mkdir()
        home.mkdir()
        node = runtime / "node.exe"
        shutil.copyfile(NODE, node)
        reporter = runtime / "reporter.mjs"
        shutil.copyfile(REPORTER, reporter)
        effective_probe(node, runtime, work, home, scratch)
        # Fixed flags only; no npm scripts, user-provided argv, child process, native addon or file writes.
        arguments = ["--permission", "--allow-fs-read=" + str(work), "--allow-fs-read=" + str(reporter),
                     *TEMPLATES[template], "--test-reporter=" + reporter.as_uri()]
        result = confined(node, arguments, work, runtime, home)
        if result["passed"]:
            counts = re.search(r"^# dot-executed-tests (\d+)\n?\Z", result["output"], flags=re.MULTILINE)
            if not counts or int(counts.group(1)) == 0:
                return {"passed": False, "exitCode": None, "output": "NO_TESTS_EXECUTED"}
        return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workspace", required=True, type=Path)
    parser.add_argument("--template", required=True, choices=tuple(TEMPLATES))
    args = parser.parse_args()
    try:
        result = run_tests(args.workspace, args.template)
    except Refused as error:
        result = {"passed": False, "exitCode": None, "output": str(error)}
    except Exception:
        result = {"passed": False, "exitCode": None, "output": "SANDBOX_UNAVAILABLE"}
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
