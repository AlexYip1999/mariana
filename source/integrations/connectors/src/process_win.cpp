#include "connector_process.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <algorithm>
#include <array>
#include <memory>
#include <stdexcept>
#include <string_view>
#include <type_traits>
#include <utility>

namespace agent::connectors::detail
{
namespace
{

constexpr DWORD Chunk = 16 * 1024;
// The JSON bridge escapes a structured artifact and its reply envelope.
constexpr std::size_t MaxOutput = 1024 * 1024;
constexpr std::size_t MaxCommand = 32767;

struct Close
{
    void operator()(HANDLE handle) const
    {
        if (handle != INVALID_HANDLE_VALUE)
        {
            CloseHandle(handle);
        }
    }
};

using Handle = std::unique_ptr<void, Close>;

[[noreturn]] void Fail(const char* action)
{
    // 命令行、工作区路径和模型输出都可能包含敏感信息。
    const auto code = GetLastError();
    throw std::runtime_error(std::string("agent process: ") + action + " (Win32 " + std::to_string(code) + ")");
}

void CheckDeadline(const ProcessRequest& request)
{
    if (request.stop.stop_requested())
    {
        throw std::runtime_error("agent process cancelled");
    }
    if (std::chrono::steady_clock::now() >= request.deadline)
    {
        throw std::runtime_error("agent process timed out");
    }
}

std::wstring Wide(const std::string& arg)
{
    if (arg.empty())
    {
        return {};
    }
    if (arg.size() >= MaxCommand * 4 || arg.find('\0') != std::string::npos)
    {
        throw std::runtime_error("invalid agent process argument");
    }
    std::wstring value(arg.size(), L'\0');
    const auto size = static_cast<int>(arg.size());
    const int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, arg.data(), size, value.data(), size);
    if (!count)
    {
        Fail("decode argument");
    }
    value.resize(count);
    return value;
}

std::wstring CommandLine(const ProcessRequest& request)
{
    const auto& exe = request.executable;
    if (!exe.is_absolute() || _wcsicmp(exe.extension().c_str(), L".exe") != 0 ||
        exe.native().find(L'\0') != std::wstring::npos || exe.native().find(L'"') != std::wstring::npos ||
        !request.cwd.is_absolute() || request.cwd.native().find(L'\0') != std::wstring::npos)
    {
        throw std::runtime_error("agent process requires an absolute .exe and working directory");
    }

    // 显式指定 lpApplicationName。其余参数按 Windows CRT 规则处理引号及其前面的反斜杠。
    std::wstring line = L"\"" + exe.native() + L"\"";
    for (const auto& arg : request.args)
    {
        if (line.size() >= MaxCommand)
        {
            break;
        }
        line += L" \"";
        std::size_t slashes = 0;
        for (const wchar_t c : Wide(arg))
        {
            if (c == L'\\')
            {
                ++slashes;
                continue;
            }
            line.append(c == L'"' ? 2 * slashes + 1 : slashes, L'\\');
            slashes = 0;
            line += c;
        }
        line.append(2 * slashes, L'\\');
        line += L'"';
    }
    if (line.size() >= MaxCommand)
    {
        throw std::runtime_error("agent process command line too long");
    }
    return line;
}

struct Pipe
{
    Handle parent;
    Handle child;

    explicit Pipe(bool parent_writes)
    {
        HANDLE read = nullptr;
        HANDLE write = nullptr;
        if (!CreatePipe(&read, &write, nullptr, 4 * Chunk))
        {
            Fail("create pipe");
        }
        parent.reset(parent_writes ? write : read);
        child.reset(parent_writes ? read : write);
        // 仅宿主一端非阻塞，避免大任务写满输入管道时，子进程又在等待输出被读取。
        DWORD mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
        if (!SetNamedPipeHandleState(parent.get(), &mode, nullptr, nullptr) ||
            !SetHandleInformation(child.get(), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
        {
            Fail("configure pipe");
        }
    }
};

Handle Launch(const ProcessRequest& request, std::wstring& line, HANDLE job, HANDLE input, HANDLE output)
{
    SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
    Handle error(CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &security, OPEN_EXISTING,
                             FILE_ATTRIBUTE_NORMAL, nullptr));
    if (error.get() == INVALID_HANDLE_VALUE)
    {
        Fail("redirect stderr");
    }

    // 只继承本次调用的三个句柄，创建时即加入 Job，子进程没有脱离清理范围的运行窗口。
    HANDLE inherited[] = {input, output, error.get()};
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
    std::vector<unsigned char> storage(bytes);
    auto* list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    if (!InitializeProcThreadAttributeList(list, 2, 0, &bytes))
    {
        Fail("initialize attributes");
    }
    using Attributes = std::remove_pointer_t<LPPROC_THREAD_ATTRIBUTE_LIST>;
    std::unique_ptr<Attributes, decltype(&DeleteProcThreadAttributeList)> attrs(list, &DeleteProcThreadAttributeList);
    if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof(inherited), nullptr,
                                   nullptr) ||
        !UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job), nullptr, nullptr))
    {
        Fail("configure inheritance");
    }

    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.StartupInfo.wShowWindow = SW_HIDE;
    startup.StartupInfo.hStdInput = input;
    startup.StartupInfo.hStdOutput = output;
    startup.StartupInfo.hStdError = error.get();
    startup.lpAttributeList = list;
    PROCESS_INFORMATION process{};
    CheckDeadline(request);
    if (!CreateProcessW(request.executable.c_str(), line.data(), nullptr, nullptr, TRUE,
                        CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr, request.cwd.c_str(),
                        &startup.StartupInfo, &process))
    {
        Fail("launch");
    }
    CloseHandle(process.hThread);
    return Handle(process.hProcess);
}

bool ReadOutput(HANDLE pipe, const ProcessRequest& request, std::string& output, std::size_t& start)
{
    std::array<char, Chunk> buffer;
    DWORD count = 0;
    if (!ReadFile(pipe, buffer.data(), Chunk, &count, nullptr))
    {
        const DWORD error = GetLastError();
        if (error == ERROR_NO_DATA || error == ERROR_BROKEN_PIPE)
        {
            return false;
        }
        Fail("read output");
    }
    if (output.size() + count > (request.artifact_reply ? 4 * MaxOutput : MaxOutput))
    {
        throw std::runtime_error("agent process output exceeds 1 MiB");
    }
    auto cursor = output.size();
    output.append(buffer.data(), count);
    if (request.on_line)
    {
        // Inspect each byte only once, including split lines and the final drain.
        while ((cursor = output.find('\n', cursor)) != std::string::npos)
        {
            CheckDeadline(request);
            ++cursor;
            request.on_line(std::string_view(output).substr(start, cursor - start));
            start = cursor;
        }
    }
    return count != 0;
}

class PipeProcess final : public ProcessChannel
{
  public:
    explicit PipeProcess(const ProcessRequest& request)
        : m_job(CreateJobObjectW(nullptr, nullptr))
    {
        CheckDeadline(request);
        auto line = CommandLine(request);
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!m_job || !SetInformationJobObject(m_job.get(), JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
        {
            Fail("create job");
        }
        m_process = Launch(request, line, m_job.get(), m_input.child.get(), m_output.child.get());
        m_input.child.reset();
        m_output.child.reset();
    }

    ProcessResult Exchange(const ProcessRequest& request) override
    {
        return Transfer(request, true);
    }

    ProcessResult Transfer(const ProcessRequest& request, bool persistent);

  private:
    Handle m_job;
    Pipe m_input{true};
    Pipe m_output{false};
    Handle m_process;
};

ProcessResult PipeProcess::Transfer(const ProcessRequest& request, bool persistent)
{
    CheckDeadline(request);
    std::string_view remaining(request.input);
    std::string response;
    std::size_t start = 0;
    for (;;)
    {
        CheckDeadline(request);
        DWORD written = 0;
        if (!remaining.empty())
        {
            const auto count = static_cast<DWORD>(std::min<std::size_t>(remaining.size(), Chunk));
            if (!WriteFile(m_input.parent.get(), remaining.data(), count, &written, nullptr))
            {
                Fail("write input");
            }
            remaining.remove_prefix(written);
        }
        if (!persistent && remaining.empty())
        {
            m_input.parent.reset();
        }
        const auto previous = response.size();
        const bool read = ReadOutput(m_output.parent.get(), request, response, start);
        if (persistent && read)
        {
            const auto newline = response.find('\n', previous);
            if (newline != std::string::npos)
            {
                if (!remaining.empty() || newline + 1 != response.size())
                {
                    throw std::runtime_error("invalid persistent agent response");
                }
                CheckDeadline(request);
                return {0, std::move(response)};
            }
        }
        const DWORD status = WaitForSingleObject(m_process.get(), read || written ? 0 : 10);
        if (status == WAIT_OBJECT_0)
        {
            break;
        }
        if (status != WAIT_TIMEOUT)
        {
            Fail("wait for exit");
        }
    }

    // 主进程已退出。结束仍持有管道句柄的后代，只读取已经写入的尾部输出。
    m_job.reset();
    if (!remaining.empty())
    {
        throw std::runtime_error("agent process exited before accepting input");
    }
    while (ReadOutput(m_output.parent.get(), request, response, start))
    {
        CheckDeadline(request);
    }
    CheckDeadline(request);
    DWORD code = 0;
    if (!GetExitCodeProcess(m_process.get(), &code))
    {
        Fail("get exit code");
    }
    return {static_cast<int>(code), std::move(response)};
}

} // namespace

ProcessResult RunProcess(const ProcessRequest& request)
{
    return PipeProcess(request).Transfer(request, false);
}

std::unique_ptr<ProcessChannel> OpenChannel(const ProcessRequest& request)
{
    return std::make_unique<PipeProcess>(request);
}

} // namespace agent::connectors::detail
