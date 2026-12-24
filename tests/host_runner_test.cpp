#include <doctest/doctest.h>

#include <chrono>
#include <filesystem>
#include <fstream>
#include <map>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <system_error>
#include <vector>

#include <nlohmann/json.hpp>

#include "agent/hosts/cli/cli_config.h"
#include "agent/hosts/cli/host_runner.h"
#include "agent/hosts/cli/tool_catalog.h"
#include "agent/hosts/common/tool_catalog.h"
#include "agent/transport/http_transport.h"

namespace
{

class ScopedWorkingDirectory
{
  public:
    explicit ScopedWorkingDirectory(const std::filesystem::path& path)
        : m_previous(std::filesystem::current_path())
    {
        std::filesystem::current_path(path);
    }

    ~ScopedWorkingDirectory()
    {
        std::error_code error;
        std::filesystem::current_path(m_previous, error);
    }

    ScopedWorkingDirectory(const ScopedWorkingDirectory&) = delete;
    ScopedWorkingDirectory& operator=(const ScopedWorkingDirectory&) = delete;

  private:
    std::filesystem::path m_previous;
};

class FixedTransport : public agent::transport::HttpTransport
{
  public:
    explicit FixedTransport(std::shared_ptr<std::vector<nlohmann::json>> requests = nullptr)
        : m_requests(std::move(requests))
    {}

    agent::transport::HttpResponse PostJson(const agent::transport::HttpRequest& request) override
    {
        if (m_requests)
        {
            m_requests->push_back(nlohmann::json::parse(request.body));
        }
        nlohmann::json parsed;
        parsed["choices"] = nlohmann::json::array();
        parsed["choices"].push_back({{"message", {{"content", "ok"}}}, {"finish_reason", "stop"}});
        agent::transport::HttpResponse response;
        response.status = 200;
        response.body = parsed.dump();
        return response;
    }

  private:
    std::shared_ptr<std::vector<nlohmann::json>> m_requests;
};

std::filesystem::path MakeTempWorkspace()
{
    const auto stamp = std::chrono::high_resolution_clock::now().time_since_epoch().count();
    const std::filesystem::path workspace =
        std::filesystem::temp_directory_path() / ("agent-core-host-" + std::to_string(stamp));
    std::filesystem::create_directories(workspace);
    return workspace;
}

agent::hosts::cli::HostEnvironment MakeEnvironment(std::map<std::string, std::string> values)
{
    agent::hosts::cli::HostEnvironment environment;
    environment.get_env = [values](const std::string& name)
    {
        const auto found = values.find(name);
        return found == values.end() ? std::string() : found->second;
    };
    environment.current_path = []
    {
        return std::filesystem::current_path();
    };
    environment.create_transport = []
    {
        return std::make_unique<FixedTransport>();
    };
    return environment;
}

int RunWithInput(const std::vector<std::string>& args, const agent::hosts::cli::HostEnvironment& environment,
                 const std::string& input_text, std::ostringstream& out, std::ostringstream& err)
{
    std::istringstream input(input_text);
    return agent::hosts::cli::RunHost(args, environment, input, out, err);
}

} // namespace

TEST_CASE("host runner prints help and version")
{
    const auto environment = MakeEnvironment({});
    std::ostringstream out;
    std::ostringstream err;

    CHECK(RunWithInput({"--help"}, environment, "", out, err) == 0);
    CHECK(out.str().find("agent-cli") != std::string::npos);

    out.str("");
    err.str("");
    CHECK(RunWithInput({"--version"}, environment, "", out, err) == 0);
    CHECK_FALSE(out.str().empty());
    CHECK(err.str().empty());
}

TEST_CASE("CLI and Eval use the same workspace tool contracts with isolated instances")
{
    const auto workspace = MakeTempWorkspace();
    const auto cli_root = workspace / "cli";
    const auto eval_root = workspace / "eval";
    std::filesystem::create_directories(cli_root);
    std::filesystem::create_directories(eval_root);
    std::ofstream(cli_root / "input.txt") << "cli";
    std::ofstream(eval_root / "input.txt") << "eval";

    const auto cli = agent::hosts::cli::DefaultToolCatalog();
    const auto eval = agent::hosts::common::WorkspaceToolCatalog();
    const std::vector<std::string> expected = {"read_file", "list_dir", "search_text"};
    CHECK(agent::hosts::cli::CliConfig{}.tool_names == expected);
    CHECK(cli.Names() == expected);
    CHECK(eval.Names() == expected);
    std::string error;
    auto cli_tools = cli.CreateRegistry(cli_root, error);
    auto eval_tools = eval.CreateRegistry(eval_root, error);
    REQUIRE(cli_tools != nullptr);
    REQUIRE(eval_tools != nullptr);
    const auto cli_specs = cli_tools->AllSpecs();
    const auto eval_specs = eval_tools->AllSpecs();
    REQUIRE(cli_specs.size() == expected.size());
    REQUIRE(eval_specs.size() == expected.size());
    for (std::size_t i = 0; i < expected.size(); ++i)
    {
        const auto& name = expected[i];
        CHECK(cli_specs[i].name == name);
        CHECK(eval_specs[i].name == name);
        CHECK(cli_specs[i].description == eval_specs[i].description);
        CHECK(cli_specs[i].parameters_json == eval_specs[i].parameters_json);
        const auto* left = cli_tools->Descriptor(name);
        const auto* right = eval_tools->Descriptor(name);
        REQUIRE(left != nullptr);
        REQUIRE(right != nullptr);
        CHECK(left->description == right->description);
        const auto descriptors = {left, right};
        for (const auto* descriptor : descriptors)
        {
            CHECK(descriptor->name == name);
            CHECK_FALSE(descriptor->side_effects);
            CHECK(descriptor->access_scope == agent::runtime::ToolAccessScope::Read);
            CHECK(descriptor->approval == agent::runtime::ToolApprovalMode::NotRequired);
            CHECK(descriptor->thread_affinity == "worker");
        }
        CHECK(cli_tools->Find(name) != eval_tools->Find(name));
    }

    const std::string args = R"({"path":"input.txt"})";
    CHECK(cli_tools->Execute("read_file", args).content == "cli");
    CHECK(eval_tools->Execute("read_file", args).content == "eval");
    std::filesystem::remove_all(workspace);
}

TEST_CASE("a failing host extension does not publish a partial registry or change other catalogs")
{
    auto cli = agent::hosts::cli::DefaultToolCatalog();
    const auto eval = agent::hosts::common::WorkspaceToolCatalog();
    agent::hosts::cli::ToolCatalog::Factory broken =
        [](const std::filesystem::path&) -> std::shared_ptr<agent::core::Tool>
    {
        throw std::runtime_error("missing dependency");
    };
    CHECK_FALSE(cli.Add("read_file", broken));
    REQUIRE(cli.Add("custom", broken));
    CHECK_FALSE(eval.Has("custom"));
    std::string error;
    CHECK(cli.CreateRegistry(std::filesystem::current_path(), error) == nullptr);
    CHECK(error.find("custom") != std::string::npos);
    CHECK(error.find("missing dependency") != std::string::npos);
}

TEST_CASE("workspace changes preserve tool configuration until explicitly enabled")
{
    const auto workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        std::ofstream("no-tools.json") << R"({"tool_names":[]})";
        auto requests = std::make_shared<std::vector<nlohmann::json>>();
        auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-only"}});
        environment.create_transport = [requests]()
        {
            return std::make_unique<FixedTransport>(requests);
        };

        std::ostringstream out;
        std::ostringstream err;
        const std::string input =
            "first\n/workspace .\nsecond\n/tools on\nthird\n/tools off\n/workspace .\nfourth\n/exit\n";

        CHECK(RunWithInput({"--config", "no-tools.json"}, environment, input, out, err) == 0);
        CHECK(err.str().empty());

        REQUIRE(requests->size() == 4);
        CHECK_FALSE((*requests)[0].contains("tools"));
        CHECK_FALSE((*requests)[1].contains("tools"));
        REQUIRE((*requests)[2]["tools"].size() == 3);
        CHECK((*requests)[2]["tools"][0]["function"]["name"] == "read_file");
        CHECK((*requests)[2]["tools"][1]["function"]["name"] == "list_dir");
        CHECK((*requests)[2]["tools"][2]["function"]["name"] == "search_text");
        CHECK_FALSE((*requests)[3].contains("tools"));
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("host runner config init command is idempotent")
{
    const std::filesystem::path workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        const auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-key"}});
        std::ostringstream out;
        std::ostringstream err;

        CHECK(RunWithInput({}, environment, "/config init\n/exit\n", out, err) == 0);
        CHECK(std::filesystem::exists(workspace / "config.local.json"));

        out.str("");
        err.str("");
        CHECK(RunWithInput({}, environment, "/config init\n/exit\n", out, err) == 0);
        CHECK(err.str().find("already exists") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("host runner reports missing api key")
{
    const std::filesystem::path workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        const auto environment = MakeEnvironment({});
        std::ostringstream out;
        std::ostringstream err;

        CHECK(RunWithInput({}, environment, "", out, err) == 2);
        CHECK(err.str().find("missing API key") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("host runner reports invalid workspace command")
{
    const std::filesystem::path workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        const auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-key"}});
        std::ostringstream out;
        std::ostringstream err;

        CHECK(RunWithInput({}, environment, "/workspace definitely-missing\n/exit\n", out, err) == 0);
        CHECK(err.str().find("invalid workspace") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("host runner can disable tools from command")
{
    const std::filesystem::path workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        const auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-key"}});
        std::ostringstream out;
        std::ostringstream err;

        CHECK(RunWithInput({}, environment, "/tools off\nhi\n/exit\n", out, err) == 0);
        CHECK(out.str().find("tools: off") != std::string::npos);
        CHECK(out.str().find("ok") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("host runner trace defaults on and shows current trace")
{
    const std::filesystem::path workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        const auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-key"}});
        std::ostringstream out;
        std::ostringstream err;

        CHECK(RunWithInput({}, environment, "hi\n/trace\n/exit\n", out, err) == 0);
        CHECK(out.str().find("Turn 1") != std::string::npos);
        CHECK(out.str().find("model_response") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("host runner shows trace and aggregates usage from commands")
{
    const std::filesystem::path workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        std::filesystem::create_directories(workspace / "traces");
        const std::filesystem::path trace_file = workspace / "traces" / "demo.jsonl";
        {
            std::ofstream file(trace_file);
            file << R"({"ts":"2026-11-01T10:00:00Z","event":"turn_start","turn":1})" << "\n";
            file
                << R"({"ts":"2026-11-01T10:00:01Z","event":"model_response","turn":1,"step":1,"ok":true,"usage":{"prompt_tokens":3,"completion_tokens":7,"total_tokens":10}})"
                << "\n";
            file << R"({"ts":"2026-11-01T10:00:02Z","event":"turn_end","turn":1,"ok":true,"steps":1,"duration_ms":10})"
                 << "\n";
        }

        const auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-key"}});
        std::ostringstream out;
        std::ostringstream err;
        const std::string input_text = "/trace show " + trace_file.string() + "\n/stats all\n/exit\n";

        CHECK(RunWithInput({}, environment, input_text, out, err) == 0);
        CHECK(out.str().find("Turn 1") != std::string::npos);
        CHECK(out.str().find("model_response") != std::string::npos);
        CHECK(out.str().find("total_tokens=10") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("host runner rejects unknown tool names at startup")
{
    const std::filesystem::path workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        const std::filesystem::path config_path = workspace / "tool-config.json";
        {
            std::ofstream file(config_path);
            file << R"({"tool_names":["missing_tool"]})";
        }

        const auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-key"}});
        std::ostringstream out;
        std::ostringstream err;
        const std::vector<std::string> args = {"--config", config_path.string()};

        CHECK(RunWithInput(args, environment, "", out, err) == 2);
        CHECK(err.str().find("unknown tool") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("host runner persists jsonl memory and recalls it in a later session")
{
    const std::filesystem::path workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        const std::filesystem::path memory_path = workspace / "memory.jsonl";
        auto requests = std::make_shared<std::vector<nlohmann::json>>();
        auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-key"}});
        environment.create_transport = [requests]()
        {
            return std::make_unique<FixedTransport>(requests);
        };

        // 第一个会话：写入两条记忆（验证 id 不互相覆盖），并验证同会话内召回注入。
        std::ostringstream out;
        std::ostringstream err;
        const std::string first_input = "/memory add 用户的电话是 13800001111\n"
                                        "/memory add 用户的邮箱是 user@example.com\n"
                                        "/memory list\n"
                                        "/memory\n"
                                        "电话\n"
                                        "/exit\n";
        CHECK(RunWithInput({"--memory", memory_path.string()}, environment, first_input, out, err) == 0);
        CHECK(out.str().find("remembered cli-") != std::string::npos);
        CHECK(out.str().find("13800001111") != std::string::npos);
        CHECK(out.str().find("user@example.com") != std::string::npos);
        CHECK(out.str().find("(2 records)") != std::string::npos);
        CHECK(std::filesystem::exists(memory_path));
        REQUIRE(requests->size() == 1);
        CHECK((*requests)[0].dump().find("13800001111") != std::string::npos);

        // 第二个会话：重新加载同一 JSONL，验证跨会话持久化与召回，随后清空。
        requests->clear();
        out.str("");
        err.str("");
        const std::string second_input = "电话\n/memory clear\n/memory\n/exit\n";
        CHECK(RunWithInput({"--memory", memory_path.string()}, environment, second_input, out, err) == 0);
        REQUIRE(requests->size() == 1);
        CHECK((*requests)[0].dump().find("13800001111") != std::string::npos);
        CHECK(out.str().find("memory cleared") != std::string::npos);
        CHECK(out.str().find("(0 records)") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("CLI recalls the requested fact after restart without exposing other facts or matching the source tag")
{
    const auto workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        auto requests = std::make_shared<std::vector<nlohmann::json>>();
        auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-only"}});
        environment.create_transport = [requests]()
        {
            return std::make_unique<FixedTransport>(requests);
        };
        const std::vector<std::string> args = {"--memory", "memory.jsonl"};
        std::ostringstream out;
        std::ostringstream err;
        SUBCASE("new records")
        {
            REQUIRE(RunWithInput(args, environment, "/memory add 张三的电话是 13800001111\n/exit\n", out, err) == 0);
            std::ifstream log("memory.jsonl");
            const auto record = nlohmann::json::parse(log).at("record");
            CHECK(record.at("tags").empty());
            CHECK_FALSE(record.at("source_session").get<std::string>().empty());
        }
        SUBCASE("existing records with a CLI source tag")
        {
            std::ofstream("memory.jsonl")
                << R"({"op":"remember","record":{"id":"cli-1-1","scope":{"kind":"cli","id":"default"},)"
                   R"("tags":["cli"],"text":"张三的电话是 13800001111"}})"
                << '\n';
        }
        const std::string more = "/memory add 李四的电话是 13900002222\n"
                                 "/memory add 张三的邮箱是 zhang@example.com\n/exit\n";
        REQUIRE(RunWithInput(args, environment, more, out, err) == 0);
        const std::string questions = "张三的电话是多少\n请问张三的电话是多少？\n"
                                      "能帮我检查CLI版本吗\nCLI\n张三的电话簿是什么\n李四的邮箱是什么？\n/exit\n";
        REQUIRE(RunWithInput(args, environment, questions, out, err) == 0);
        CHECK(err.str().empty());
        REQUIRE(requests->size() == 6);
        for (std::size_t index = 0; index < requests->size(); ++index)
        {
            CAPTURE(index);
            const auto& messages = requests->at(index).at("messages");
            const auto body = messages.dump();
            CHECK((body.find("<memory>") != std::string::npos) == (index < 2));
            CHECK((body.find("13800001111") != std::string::npos) == (index < 2));
            CHECK(body.find("13900002222") == std::string::npos);
            CHECK(body.find("zhang@example.com") == std::string::npos);
        }
    }
    std::filesystem::remove_all(workspace);
}

#ifdef AGENT_CLI_TEST_TEAMS
TEST_CASE("the team shell needs no model or account and reports the full handoff")
{
    agent::hosts::cli::HostEnvironment environment;
    std::ostringstream out;
    std::ostringstream err;
    const std::string input = "/team create local\n"
                              "/dispatch docs links 检查 guide v7\n"
                              "/dispatch docs links 检查 guide v7\n"
                              "/event available qa other\n"
                              "/wait 5000\n/status docs\n"
                              "/event available qa links\n/event available qa links\n"
                              "/wait 5000\n/status docs\n"
                              "/event unavailable qa links\n"
                              "/dispatch next links queue me\n/status\n"
                              "/event withdraw next\n/status next\n/exit\n";
    REQUIRE(RunWithInput({"--team"}, environment, input, out, err) == 0);
    CHECK(err.str().empty());
    const auto text = out.str();
    CHECK(text.find("duplicate task=docs stage=waiting") != std::string::npos);
    CHECK(text.find("verifier=qa methods=[\"other\"]") != std::string::npos);
    CHECK(text.find("task=docs stage=done") != std::string::npos);
    CHECK(text.find("docs/1/verify member=qa state=succeeded") != std::string::npos);
    CHECK(text.find("docs/1/review member=lead state=succeeded") != std::string::npos);
    CHECK(text.find("docs/1/build member=builder state=succeeded") != std::string::npos);
    CHECK(text.find("result=\"simulated:检查 guide v7\"") != std::string::npos);
    CHECK(text.find("task=next stage=waiting method=links state=waiting-for-method") != std::string::npos);
    CHECK(text.find("task=next stage=withdrawn") != std::string::npos);
}

TEST_CASE("invalid team input cannot change live tasks or nominate a non-verifier")
{
    std::ostringstream out;
    std::ostringstream err;
    const std::string input =
        "/team create local\n/dispatch t check original\n/dispatch t check replacement\n"
        "/event available lead check\n/event forged qa check\n/status t\n"
        "/team create replacement\n/wait -5\n/cancel t\n/team close\n/team create second\n/status\n/exit\n";
    REQUIRE(RunWithInput({"--team"}, {}, input, out, err) == 0);
    CHECK(err.str().find("task id conflict") != std::string::npos);
    CHECK(err.str().find("unknown verifier: lead") != std::string::npos);
    CHECK(err.str().find("team already active") != std::string::npos);
    CHECK(err.str().find("expected /wait") != std::string::npos);
    CHECK(out.str().find("input=\"original\"") != std::string::npos);
    CHECK(out.str().find("stage=withdrawn") != std::string::npos);
    CHECK(out.str().find("team=second tasks=0") != std::string::npos);
    CHECK(out.str().find("state=succeeded") == std::string::npos);
}

TEST_CASE("normal chat and team commands remain isolated in the same interactive host")
{
    const auto workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        auto requests = std::make_shared<std::vector<nlohmann::json>>();
        auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-only"}});
        environment.create_transport = [requests]()
        {
            return std::make_unique<FixedTransport>(requests);
        };
        std::ostringstream out;
        std::ostringstream err;
        const std::string input =
            "one\n/team create lab\n/plan\n/event available qa check\n/dispatch t check TEAM_TEXT\n"
            "/wait\n/status t\ntwo\n/exit\n";
        REQUIRE(RunWithInput({}, environment, input, out, err) == 0);
        CHECK(out.str().find("task=t stage=done") != std::string::npos);
        REQUIRE(requests->size() == 2);
        CHECK(requests->back().dump().find("TEAM_TEXT") == std::string::npos);
        CHECK(requests->back().dump().find("one") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("script mode fails closed on bad input and unfinished work including explicit close")
{
    const auto workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        std::ostringstream out;
        std::ostringstream err;
        const std::vector<std::string> args{"--team", "--script", "team script.txt"};
        CHECK(RunWithInput(args, {}, "", out, err) == 2);
        std::ofstream("team script.txt") << "/team create lab\n/dispatch x review still waiting\n/wait\n";
        CHECK(RunWithInput(args, {}, "", out, err) == 1);
        std::ofstream("team script.txt", std::ios::app) << "/team close\n/team create another\n";
        CHECK(RunWithInput(args, {}, "", out, err) == 1);
        std::ofstream("team script.txt") << "/bad\n/team create not-run\n";
        CHECK(RunWithInput(args, {}, "", out, err) == 2);
        CHECK(out.str().find("not-run") == std::string::npos);
        std::ofstream("team script.txt") << "\xef\xbb\xbf# header\n/team create lab\n"
                                            "/dispatch x review queued\n/cancel x\n/wait\n/status\n";
        CHECK(RunWithInput(args, {}, "", out, err) == 0);
    }
    std::filesystem::remove_all(workspace);
}

TEST_CASE("org team dispatch allows '-' to omit method for ungated workflows and rejects it for gated ones")
{
    const auto workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        std::ofstream("ungated.json")
            << R"({"id":"u","name":"U","steps":[{"name":"s","role":"r","action":"a","decision":"ok","members":[{"id":"m","label":"M","engine":"offline"}]}]})";
        std::ofstream("gated.json")
            << R"({"id":"g","name":"G","steps":[{"name":"s","role":"r","action":"a","decision":"ok","requires_method":true,"members":[{"id":"m","label":"M","engine":"offline"}]}]})";
        std::ostringstream out;
        std::ostringstream err;
        const std::string ok_input =
            "/team create u org ungated.json\n/dispatch task1 - run without method\n/wait 5000\n/status task1\n/exit\n";
        REQUIRE(RunWithInput({"--team"}, {}, ok_input, out, err) == 0);
        CHECK(err.str().empty());
        CHECK(out.str().find("\"stage\":\"done\"") != std::string::npos);
        CHECK(out.str().find("\"method\":\"\"") != std::string::npos);

        out.str("");
        err.str("");
        const std::string bad_input = "/team create g org gated.json\n/dispatch task1 - missing method\n/exit\n";
        REQUIRE(RunWithInput({"--team"}, {}, bad_input, out, err) == 0);
        CHECK(err.str().find("team error:") != std::string::npos);
    }
    std::filesystem::remove_all(workspace);
}
#endif

TEST_CASE("CLI searches skip real session traces and configured memory after rebuilding the tool registry")
{
    class SearchTransport final : public FixedTransport
    {
      public:
        using FixedTransport::FixedTransport;

        agent::transport::HttpResponse PostJson(const agent::transport::HttpRequest& request) override
        {
            auto response = FixedTransport::PostJson(request);
            if (m_first)
            {
                m_first = false;
                response.body = R"({"choices":[{"finish_reason":"tool_calls","message":{"content":null,)"
                                R"("tool_calls":[{"id":"c1","type":"function","function":{"name":"search_text",)"
                                R"("arguments":"{\"query\":\"LOG_ONLY_NEEDLE\"}"}}]}}]})";
            }
            return response;
        }

      private:
        bool m_first = true;
    };

    const auto workspace = MakeTempWorkspace();
    {
        ScopedWorkingDirectory scoped(workspace);
        auto environment = MakeEnvironment({{"DEEPSEEK_API_KEY", "test-only"}});
        std::ostringstream out;
        std::ostringstream err;
        REQUIRE(RunWithInput({}, environment, "LOG_ONLY_NEEDLE first session\n/exit\n", out, err) == 0);
        const auto first_trace = std::filesystem::directory_iterator("traces")->path();
        std::ifstream trace(first_trace);
        std::ostringstream contents;
        contents << trace.rdbuf();
        REQUIRE(contents.str().find("LOG_ONLY_NEEDLE") != std::string::npos);
        std::ofstream("corpus.jsonl") << "LOG_ONLY_NEEDLE project data\n";
        auto requests = std::make_shared<std::vector<nlohmann::json>>();
        environment.create_transport = [requests]()
        {
            return std::make_unique<SearchTransport>(requests);
        };
        const auto input = "/memory add LOG_ONLY_NEEDLE private\n/workspace .\nLOG_ONLY_NEEDLE second session\n/exit\n";
        REQUIRE(RunWithInput({"--memory", "custom-history.jsonl"}, environment, input, out, err) == 0);
        REQUIRE(requests->size() == 2);
        const auto& message = requests->back().at("messages").back();
        REQUIRE(message.at("role") == "tool");
        CHECK(message.at("content") == "corpus.jsonl:1: LOG_ONLY_NEEDLE project data");
    }
    std::filesystem::remove_all(workspace);
}
