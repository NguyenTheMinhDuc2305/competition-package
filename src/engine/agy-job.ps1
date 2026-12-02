# Internal process-lifetime helper. No prompt/command interpolation and no credentials in logs.
# The Job handle is non-inheritable: killing this wrapper closes it and kills all job members.
# A pinned process handle also detects parent Pi death; no child starts for an already-dead parent.
$ErrorActionPreference = 'Stop'
$command = $env:PI_AGY_COMMAND
$control = $env:PI_AGY_CONTROL
[Environment]::SetEnvironmentVariable('PI_AGY_COMMAND', $null, 'Process')
[Environment]::SetEnvironmentVariable('PI_AGY_CONTROL', $null, 'Process')
try {
    $spec = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($command)) | ConvertFrom-Json
    $command = $null
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class PiAgyJob {
    const uint WAIT_OBJECT_0 = 0, WAIT_TIMEOUT = 258;
    const uint CREATE_SUSPENDED = 4, CREATE_NO_WINDOW = 0x08000000;
    const uint STARTF_USESTDHANDLES = 0x100, HANDLE_FLAG_INHERIT = 1;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public BasicLimits BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct StartupInfo {
        public uint cb;
        public string lpReserved, lpDesktop, lpTitle;
        public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public ushort wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr hProcess, hThread;
        public uint dwProcessId, dwThreadId;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting info, uint size, IntPtr returned);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string cwd,
        ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    static IntPtr InheritedStandardHandle(int which) {
        IntPtr handle = GetStdHandle(which);
        if (handle == IntPtr.Zero || handle == new IntPtr(-1) || !SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
            throw new InvalidOperationException();
        return handle;
    }

    static bool EmptyJob(IntPtr job) {
        // A successful Terminate call merely REQUESTS termination. Verify the job is empty.
        if (!TerminateJobObject(job, 143)) return false;
        var watch = Stopwatch.StartNew();
        do {
            Accounting info;
            if (!QueryInformationJobObject(job, 1, out info, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) return false;
            if (info.ActiveProcesses == 0) return true;
            Thread.Sleep(20);
        } while (watch.ElapsedMilliseconds < 5000);
        return false;
    }

    static bool ParentAlive(IntPtr parent) {
        uint wait = WaitForSingleObject(parent, 0);
        if (wait == WAIT_TIMEOUT) return true;
        if (wait == WAIT_OBJECT_0) return false;
        throw new InvalidOperationException(); // failed identity/liveness check: fail closed
    }

    public static int Run(string file, string commandLine, string control, uint parentPid, long parentCreatedBeforeUnixMs) {
        IntPtr job = IntPtr.Zero, parent = IntPtr.Zero;
        ProcessInfo process = new ProcessInfo();
        bool assigned = false, clean = false;
        int exitCode = 125;
        try {
            // Open a non-inheritable SYNCHRONIZE | QUERY_LIMITED_INFORMATION handle.
            // Holding the handle pins this process identity even if its PID is later reused.
            // Compilation may have taken time: check liveness BEFORE creating any child.
            parent = OpenProcess(0x00100000 | 0x1000, false, parentPid);
            if (parent == IntPtr.Zero) throw new InvalidOperationException();
            long creation, exit, kernel, user;
            if (!GetProcessTimes(parent, out creation, out exit, out kernel, out user) ||
                creation > checked((parentCreatedBeforeUnixMs + 11644473600000L) * 10000L)) throw new InvalidOperationException();
            if (!ParentAlive(parent) || File.Exists(Path.Combine(control, "stop"))) { clean = true; return 143; }
            job = CreateJobObjectW(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new InvalidOperationException();
            ExtendedLimits limits = new ExtendedLimits();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))) throw new InvalidOperationException();
            StartupInfo startup = new StartupInfo();
            startup.cb = (uint)Marshal.SizeOf(typeof(StartupInfo));
            startup.dwFlags = STARTF_USESTDHANDLES;
            startup.hStdInput = InheritedStandardHandle(-10);
            startup.hStdOutput = InheritedStandardHandle(-11);
            startup.hStdError = InheritedStandardHandle(-12);
            // No user code executes until assignment succeeds. Default Job restrictions prohibit
            // breakaway; detached grandchildren remain members even after the root exits.
            if (!ParentAlive(parent)) return 143;
            if (!CreateProcessW(file, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true,
                CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, null, ref startup, out process)) throw new InvalidOperationException();
            if (!AssignProcessToJobObject(job, process.hProcess)) throw new InvalidOperationException();
            assigned = true;
            // If Pi died while assigning the suspended child, terminate it without running it.
            if (!ParentAlive(parent)) return 143;
            if (ResumeThread(process.hThread) == UInt32.MaxValue) throw new InvalidOperationException();
            while (true) {
                if (!ParentAlive(parent)) { exitCode = 143; break; }
                uint wait = WaitForSingleObject(process.hProcess, 50);
                if (wait == WAIT_OBJECT_0) {
                    uint code;
                    if (!GetExitCodeProcess(process.hProcess, out code)) throw new InvalidOperationException();
                    exitCode = unchecked((int)code);
                    break;
                }
                if (wait != WAIT_TIMEOUT) throw new InvalidOperationException();
                if (File.Exists(Path.Combine(control, "stop"))) { exitCode = 143; break; }
            }
        } catch {
            // Never echo the command, JSON envelope, paths or exception contents.
            Console.Error.WriteLine("AGY contained process launch/wait failed.");
        } finally {
            if (assigned) clean = EmptyJob(job);
            else if (process.hProcess != IntPtr.Zero) {
                // Assignment failed: root is still suspended and has never spawned descendants.
                clean = TerminateProcess(process.hProcess, 143) && WaitForSingleObject(process.hProcess, 5000) == WAIT_OBJECT_0;
            } else clean = true; // no child was created
            if (process.hThread != IntPtr.Zero) CloseHandle(process.hThread);
            if (process.hProcess != IntPtr.Zero) CloseHandle(process.hProcess);
            if (job != IntPtr.Zero && !CloseHandle(job)) clean = false;
            if (parent != IntPtr.Zero) CloseHandle(parent);
            if (clean) {
                try { File.WriteAllText(Path.Combine(control, "clean"), "clean"); }
                catch { clean = false; }
            }
            if (!clean) Console.Error.WriteLine("AGY job cleanup unconfirmed; do not retry automatically.");
        }
        return clean ? exitCode : 125;
    }
}
'@
    $code = [PiAgyJob]::Run([string]$spec.file, [string]$spec.commandLine, $control, [uint32]$spec.parentPid, [long]$spec.parentCreatedBeforeUnixMs)
    [Environment]::Exit($code)
} catch {
    # Includes compiler/decode failures; without a clean marker the caller fails closed.
    [Console]::Error.WriteLine('AGY job wrapper failed; cleanup is unconfirmed.')
    [Environment]::Exit(125)
}
