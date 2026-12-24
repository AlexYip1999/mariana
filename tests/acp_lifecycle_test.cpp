#include "agent/connectors/acp_endpoint.h"

#include <windows.h>

#include <algorithm>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
using namespace std::chrono_literals;
using namespace agent::orchestration;
using Clock = std::chrono::steady_clock;
namespace fs = std::filesystem;

void Require(bool condition, const char* message)
{
    if (!condition)
    {
        throw std::runtime_error(message);
    }
}

struct Workspace
{
    fs::path path = fs::canonical(fs::current_path()) /
                    ("acp-lifecycle-" + std::to_string(GetCurrentProcessId()) + "-" + std::to_string(GetTickCount64()));

    Workspace()
    {
        Require(fs::create_directory(path), "cannot create isolated workspace");
    }

    ~Workspace()
    {
        std::error_code ignored;
        fs::remove(path / "ready", ignored);
        fs::remove(path / "observed", ignored);
        fs::remove(path, ignored);
    }
};

void CheckDeadline(AgentEndpoint& endpoint)
{
    const auto start = Clock::now();
    const auto result = endpoint.Execute({"deadline", "test", "delay", 200ms, {}});
    Require(result.status == EndpointStatus::Expired && result.content.empty(), "deadline did not suppress reply");
    Require(Clock::now() - start < 5s, "deadline waited for the fixture to exit");
}

void CheckCancellation(AgentEndpoint& endpoint, const fs::path& workspace)
{
    EndpointResult result;
    std::jthread worker(
        [&](std::stop_token stop)
        {
            result = endpoint.Execute({"cancel", "test", "spawn", 12s, stop});
        });

    // 等孙进程确认启动，再持有其进程句柄。固定延迟会使慢速 CI 误测成启动前取消。
    DWORD pid = 0;
    const auto until = Clock::now() + 6s;
    while (Clock::now() < until)
    {
        char marker = 0;
        if (std::ifstream(workspace / "ready") >> pid >> marker && marker == '!')
        {
            break;
        }
        pid = 0;
        std::this_thread::sleep_for(10ms);
    }
    Require(pid != 0, "fixture descendant did not start");
    std::unique_ptr<void, decltype(&CloseHandle)> child(OpenProcess(SYNCHRONIZE, FALSE, pid), &CloseHandle);
    Require(child && WaitForSingleObject(child.get(), 0) == WAIT_TIMEOUT, "fixture descendant already exited");

    const auto start = Clock::now();
    worker.request_stop();
    worker.join();
    Require(result.status == EndpointStatus::Cancelled && result.content.empty(), "stop did not suppress reply");
    Require(Clock::now() - start < 4s, "stop waited for the fixture to exit");
    Require(WaitForSingleObject(child.get(), 2000) == WAIT_OBJECT_0, "stop left a live descendant");
}

void CheckProgress(const fs::path& node, const fs::path& bridge, const fs::path& workspace)
{
    using namespace agent::connectors;
    AcpConfig config{AcpEngine::Codex, node, bridge, workspace, {}, true};
    std::vector<std::string> events;
    std::stop_source cancel;
    const auto run = [&](const std::string& mode)
    {
        events.clear();
        return MakeAcpEndpoint(config)->Execute({"D1", "seat", mode, 8s, cancel.get_token()});
    };
    Require(run("disabled").native_team.has_value(), "native progress was enabled without a listener");
    config.progress =
        [&](const std::string& order, const std::string& seat, const std::string& phase, const std::string& id)
    {
        events.push_back(order + "/" + seat + "/" + phase + "/" + id);
        if (events.size() == 1)
        {
            std::ofstream(workspace / "observed") << '!';
        }
    };
    config.native_team = false;
    Require(run("plain").status == EndpointStatus::Succeeded && events.empty(), "ordinary ACP changed");
    config.native_team = true;
    Require(run("legacy").native_team.has_value() && events.empty(), "legacy bridge should still work");
    auto result = run("live");
    Require(result.status == EndpointStatus::Succeeded && result.content == "verified" && result.native_team,
            "split or adjacent native progress frames failed");
    const std::vector<std::string> expected{
        "D1/seat/started/native/aaaaaaaaaaaa", "D1/seat/started/native/bbbbbbbbbbbb",
        "D1/seat/reported/native/aaaaaaaaaaaa", "D1/seat/reported/native/bbbbbbbbbbbb"};
    Require(events == expected, "native progress event order, target or digest changed");
    const char* invalid[] = {"before", "repeat",  "duplicate", "third", "private", "malformed",
                             "keys",   "partial", "different", "late",  "overflow"};
    for (const auto* mode : invalid)
    {
        result = run(mode);
        Require(result.status == EndpointStatus::Failed && !result.native_team && result.content.empty(), mode);
        Require(events.size() <= expected.size() && std::equal(events.begin(), events.end(), expected.begin()),
                "invalid progress was published");
    }
    config.progress = [](const auto&...)
    {
        throw std::runtime_error("disconnected observer");
    };
    Require(run("throw").native_team.has_value(), "observer failure changed delivery");
    config.progress = [&](const auto&...)
    {
        cancel.request_stop();
    };
    Require(run("cancel").status == EndpointStatus::Cancelled, "stop did not interrupt live native progress");
}

void CheckInputLimit(AgentEndpoint& endpoint)
{
    const std::string oversized(128001, 'x');
    const auto result = endpoint.Execute({"oversized", "test", oversized, 1s, {}});
    Require(result.status == EndpointStatus::Failed && result.content.empty() && result.error == "ACP: input_limit",
            "oversized ACP input did not report public ACP: input_limit code");
}

} // namespace

int wmain(int argc, wchar_t** argv)
try
{
    Require(argc == 3, "expected Node and delay fixture paths");
    const Workspace workspace;
    using namespace agent::connectors;
    auto endpoint =
        MakeAcpEndpoint({AcpEngine::Codex, fs::canonical(argv[1]), fs::canonical(argv[2]), workspace.path, {}});
    CheckInputLimit(*endpoint);
    CheckDeadline(*endpoint);
    CheckCancellation(*endpoint, workspace.path);
    CheckProgress(fs::canonical(argv[1]), fs::canonical(argv[2]).parent_path() / "acp-progress.mjs", workspace.path);
    return 0;
}
catch (const std::exception& ex)
{
    std::cerr << "ACP lifecycle: " << ex.what() << '\n';
    return 1;
}
