"""Windows x64 job object. A child receives no stdin until assignment succeeds."""
import ctypes as ct
from ctypes import wintypes as w

class BasicLimits(ct.Structure):
    _fields_ = [("process_time", ct.c_int64), ("job_time", ct.c_int64), ("flags", w.DWORD),
                ("min_ws", ct.c_size_t), ("max_ws", ct.c_size_t), ("active", w.DWORD),
                ("affinity", ct.c_size_t), ("priority", w.DWORD), ("schedule", w.DWORD)]

class ExtendedLimits(ct.Structure):
    _fields_ = [("basic", BasicLimits), ("io", ct.c_uint64 * 6), ("memory", ct.c_size_t * 4)]


def checked(name, result, *args):
    func = getattr(kernel, name)
    func.argtypes = args
    func.restype = result
    def call(*values):
        value = func(*values)
        if not value:
            raise ct.WinError(ct.get_last_error())
        return value
    return call


kernel = ct.WinDLL("kernel32", use_last_error=True)
create = checked("CreateJobObjectW", w.HANDLE, ct.c_void_p, w.LPCWSTR)
configure = checked("SetInformationJobObject", w.BOOL, w.HANDLE, w.INT, ct.c_void_p, w.DWORD)
open_process = checked("OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
assign = checked("AssignProcessToJobObject", w.BOOL, w.HANDLE, w.HANDLE)
terminate = checked("TerminateJobObject", w.BOOL, w.HANDLE, w.UINT)
close = checked("CloseHandle", w.BOOL, w.HANDLE)


class Job:
    def __init__(self):
        self.handle = create(None, None)
        try:
            limits = ExtendedLimits()
            limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            configure(self.handle, 9, ct.byref(limits), ct.sizeof(limits))
        except BaseException:
            self.close()
            raise

    def attach(self, pid):
        process = open_process(0x0100 | 0x0001, False, pid)  # SET_QUOTA | TERMINATE
        try:
            assign(self.handle, process)
        finally:
            close(process)

    def terminate(self, code):
        terminate(self.handle, code)

    def close(self):
        if self.handle:
            close(self.handle)
            self.handle = None
