"""Windows AppContainer process primitives for the private Orchestra acceptance harness."""
import ctypes as C
from ctypes import wintypes as W
from contextlib import contextmanager
import os
import subprocess
import uuid

kernel = C.WinDLL("kernel32", use_last_error=True)
userenv = C.WinDLL("userenv", use_last_error=True)
advapi = C.WinDLL("advapi32", use_last_error=True)
ptr = C.c_void_p
size = C.c_size_t


def api(library, name, result, *parameters):
    function = getattr(library, name)
    function.restype = result
    function.argtypes = parameters
    return function


class Startup(C.Structure):
    _fields_ = [("cb", W.DWORD), ("lpReserved", W.LPWSTR), ("lpDesktop", W.LPWSTR), ("lpTitle", W.LPWSTR),
                ("dwX", W.DWORD), ("dwY", W.DWORD), ("dwXSize", W.DWORD), ("dwYSize", W.DWORD),
                ("dwXCountChars", W.DWORD), ("dwYCountChars", W.DWORD), ("dwFillAttribute", W.DWORD),
                ("dwFlags", W.DWORD), ("wShowWindow", W.WORD), ("cbReserved2", W.WORD),
                ("lpReserved2", ptr), ("hStdInput", W.HANDLE), ("hStdOutput", W.HANDLE), ("hStdError", W.HANDLE)]


class ExtendedStartup(C.Structure):
    _fields_ = [("startup", Startup), ("attributes", ptr)]


class Capabilities(C.Structure):
    _fields_ = [("sid", ptr), ("capabilities", ptr), ("count", W.DWORD), ("reserved", W.DWORD)]


class Process(C.Structure):
    _fields_ = [("process", W.HANDLE), ("thread", W.HANDLE), ("pid", W.DWORD), ("tid", W.DWORD)]


create_profile = api(userenv, "CreateAppContainerProfile", C.c_long, W.LPCWSTR, W.LPCWSTR, W.LPCWSTR,
                     ptr, W.DWORD, C.POINTER(ptr))
delete_profile = api(userenv, "DeleteAppContainerProfile", C.c_long, W.LPCWSTR)
string_sid = api(advapi, "ConvertSidToStringSidW", W.BOOL, ptr, C.POINTER(W.LPWSTR))
free_sid = api(advapi, "FreeSid", ptr, ptr)
local_free = api(kernel, "LocalFree", ptr, ptr)
init = api(kernel, "InitializeProcThreadAttributeList", W.BOOL, ptr, W.DWORD, W.DWORD, C.POINTER(size))
update = api(kernel, "UpdateProcThreadAttribute", W.BOOL, ptr, W.DWORD, size, ptr, size, ptr, ptr)
delete = api(kernel, "DeleteProcThreadAttributeList", None, ptr)
create = api(kernel, "CreateProcessW", W.BOOL, W.LPCWSTR, W.LPWSTR, ptr, ptr, W.BOOL, W.DWORD, ptr,
             W.LPCWSTR, C.POINTER(ExtendedStartup), C.POINTER(Process))
open_token = api(advapi, "OpenProcessToken", W.BOOL, W.HANDLE, W.DWORD, C.POINTER(W.HANDLE))
token_info = api(advapi, "GetTokenInformation", W.BOOL, W.HANDLE, W.DWORD, ptr, W.DWORD, C.POINTER(W.DWORD))
equal_sid = api(advapi, "EqualSid", W.BOOL, ptr, ptr)
wait = api(kernel, "WaitForSingleObject", W.DWORD, W.HANDLE, W.DWORD)
exit_code = api(kernel, "GetExitCodeProcess", W.BOOL, W.HANDLE, C.POINTER(W.DWORD))
terminate = api(kernel, "TerminateProcess", W.BOOL, W.HANDLE, W.UINT)
resume = api(kernel, "ResumeThread", W.DWORD, W.HANDLE)
close = api(kernel, "CloseHandle", W.BOOL, W.HANDLE)


def check(ok):
    if not ok:
        raise C.WinError(C.get_last_error())


@contextmanager
def container_identity():
    name = "Orchestra.Private." + uuid.uuid4().hex
    sid = ptr()
    result = create_profile(name, name, "Disposable Orchestra acceptance probe", None, 0, C.byref(sid))
    if result < 0:
        raise OSError(f"CreateAppContainerProfile failed: {result:#x}")
    try:
        encoded = W.LPWSTR()
        check(string_sid(sid, C.byref(encoded)))
        try:
            yield sid, encoded.value
        finally:
            local_free(C.cast(encoded, ptr))
    finally:
        free_sid(sid)
        result = delete_profile(name)
        if result < 0:
            raise OSError(f"DeleteAppContainerProfile failed for {name}: {result:#x}")


def check_identity(process, sid):
    token = W.HANDLE()
    check(open_token(process, 0x0008, C.byref(token)))  # TOKEN_QUERY
    try:
        actual = W.DWORD()
        needed = W.DWORD()
        check(token_info(token, 29, C.byref(actual), C.sizeof(actual), C.byref(needed)))  # TokenIsAppContainer
        if actual.value != 1:
            raise RuntimeError("child token is not an AppContainer")
        token_info(token, 31, None, 0, C.byref(needed))  # TokenAppContainerSid
        data = C.create_string_buffer(needed.value)
        check(token_info(token, 31, data, needed.value, C.byref(needed)))
        if not equal_sid(C.cast(data, C.POINTER(ptr))[0], sid):
            raise RuntimeError("unexpected child AppContainer SID")
    finally:
        close(token)


def run_confined(sid, exe, arguments, cwd, environment, timeout_ms=30000):
    """Verify the suspended child's token before running it. No inherited handles or capabilities."""
    length = size()
    init(None, 1, 0, C.byref(length))
    attributes = C.create_string_buffer(length.value)
    check(init(attributes, 1, 0, C.byref(length)))
    try:
        security = Capabilities(sid=sid)
        check(update(attributes, 0, 0x00020009, C.byref(security), C.sizeof(security), None, None))
        startup = ExtendedStartup()
        startup.startup.cb = C.sizeof(startup)
        startup.attributes = C.cast(attributes, ptr)
        command = C.create_unicode_buffer(subprocess.list2cmdline([os.fspath(exe), *map(os.fspath, arguments)]))
        env = C.create_unicode_buffer("\0".join(f"{k}={v}" for k, v in sorted(environment.items())) + "\0\0")
        process = Process()
        flags = 0x00080000 | 0x08000000 | 0x00000400 | 0x00000004  # extended, hidden, unicode, suspended
        check(create(os.fspath(exe), command, None, None, False, flags, env, os.fspath(cwd),
                     C.byref(startup), C.byref(process)))
        try:
            check_identity(process.process, sid)
            if resume(process.thread) == 0xffffffff:
                raise C.WinError(C.get_last_error())
            result = wait(process.process, timeout_ms)
            if result != 0:
                raise RuntimeError(f"confined process wait result {result}")
            code = W.DWORD()
            check(exit_code(process.process, C.byref(code)))
            return code.value
        except BaseException:
            terminate(process.process, 1)
            wait(process.process, 5000)
            raise
        finally:
            close(process.thread)
            close(process.process)
    finally:
        delete(attributes)
