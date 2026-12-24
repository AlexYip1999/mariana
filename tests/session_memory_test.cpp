#include <doctest/doctest.h>

#include <chrono>
#include <memory>
#include <stop_token>
#include <string>
#include <utility>
#include <vector>

#include "agent/core/chat_model.h"
#include "agent/core/conversation.h"
#include "agent/core/memory.h"
#include "agent/core/summarizer.h"
#include "agent/plugins/memory/model_summarizer.h"
#include "agent/plugins/memory/rule_based_summarizer.h"
#include "agent/runtime/agent.h"
#include "agent/runtime/agent_runner.h"
#include "agent/runtime/memory_policy.h"
#include "support/runtime_fixture.h"

namespace
{

class FakeChatModel final : public agent::core::ChatModel
{
  public:
    agent::core::ChatResponse Chat(const agent::core::ChatRequest& request) override
    {
        requests.push_back(request);
        return response;
    }

    std::vector<agent::core::ChatRequest> requests;
    agent::core::ChatResponse response;
};

class FakeSummarizer final : public agent::core::Summarizer
{
  public:
    agent::core::SummaryResult Summarize(const agent::core::SummaryRequest& request) override
    {
        requests.push_back(request);
        if (cancel)
        {
            cancel->request_stop();
        }
        return result;
    }

    std::vector<agent::core::SummaryRequest> requests;
    agent::core::SummaryResult result;
    std::stop_source* cancel = nullptr;
};

std::shared_ptr<FakeSummarizer> MakeSummarizer()
{
    auto summarizer = std::make_shared<FakeSummarizer>();
    summarizer->result.ok = true;
    summarizer->result.summary = "SUMMARY";
    return summarizer;
}

std::size_t CountRole(const agent::core::Conversation& conversation, agent::core::ChatRole role)
{
    std::size_t count = 0;
    for (const agent::core::ChatMessage& message : conversation.messages)
    {
        if (message.role == role)
        {
            ++count;
        }
    }
    return count;
}

bool HasSummaryMessage(const agent::core::Conversation& conversation, const std::string& needle = std::string())
{
    for (const agent::core::ChatMessage& message : conversation.messages)
    {
        if (message.role == agent::core::ChatRole::System &&
            message.content.rfind(agent::core::kSummaryMessagePrefix, 0) == 0)
        {
            if (needle.empty() || message.content.find(needle) != std::string::npos)
            {
                return true;
            }
        }
    }
    return false;
}

agent::core::SummaryRequest MakeSummaryRequest()
{
    agent::core::SummaryRequest request;
    request.turns.push_back({agent::core::ChatRole::User, "电话是 13800001111", {}, {}});
    request.turns.push_back({agent::core::ChatRole::Assistant, "好的，已记住", {}, {}});
    return request;
}

} // namespace

TEST_CASE("session compacts old turns into a summary and keeps recent turns")
{
    FakeChatModel model;
    model.response.ok = true;
    model.response.content = "ok";

    agent::runtime::ServiceRegistry services;
    services.Set<agent::runtime::ToolPolicy>(std::make_shared<agent::runtime::AllowAllToolPolicy>());
    services.Set<agent::runtime::ContextPolicy>(std::make_shared<agent::runtime::KeepRecentTurnsPolicy>());
    services.Set<agent::runtime::ToolOutputPolicy>(std::make_shared<agent::runtime::TruncateToolOutputPolicy>());

    auto dependencies = agent::tests::MakeRunnerDependencies(model, services);
    auto summarizer = MakeSummarizer();
    dependencies.summarizer = summarizer;

    agent::runtime::AgentProfile profile;
    profile.system_prompt = "be brief";
    profile.memory_policy.enable_compaction = true;
    profile.memory_policy.compact_trigger_chars = 10;
    profile.memory_policy.compact_keep_recent_turns = 2;

    agent::runtime::AgentDescriptor descriptor;
    descriptor.id.value = "npc";
    agent::runtime::AgentDependencies agent_dependencies;
    agent_dependencies.executor = std::make_shared<agent::runtime::AgentRunner>(dependencies);
    agent::runtime::Agent agent(descriptor, profile, agent_dependencies, "session-compact");

    REQUIRE(agent.Send("turn-1").Ok());
    REQUIRE(agent.Send("turn-2").Ok());
    REQUIRE(agent.Send("turn-3").Ok());

    const agent::core::Conversation history = agent.History();
    REQUIRE(history.messages.size() == 6);
    CHECK(history.messages[0].content == "be brief");
    CHECK(HasSummaryMessage(history, "SUMMARY"));
    CHECK(CountRole(history, agent::core::ChatRole::User) == 2);
    CHECK(history.messages[2].content == "turn-2");
    CHECK(history.messages[4].content == "turn-3");

    REQUIRE(summarizer->requests.size() == 1);
    CHECK(summarizer->requests.front().max_chars == 2000);
    CHECK(summarizer->requests.front().turns.size() == 2);
    CHECK(summarizer->requests.front().turns.front().content == "turn-1");
}

TEST_CASE("successive compactions include the previous summary and exclude the profile prompt")
{
    FakeChatModel model;
    model.response.ok = true;
    model.response.content = "ok";
    agent::runtime::ServiceRegistry services;
    auto dependencies = agent::tests::MakeRunnerDependencies(model, services);
    auto summarizer = MakeSummarizer();
    dependencies.summarizer = summarizer;
    agent::runtime::AgentProfile profile;
    profile.system_prompt = "original";
    profile.memory_policy.enable_compaction = true;
    profile.memory_policy.compact_trigger_chars = 1;
    profile.memory_policy.compact_keep_recent_turns = 1;
    agent::runtime::AgentSession session(profile, std::make_shared<agent::runtime::AgentRunner>(dependencies));

    REQUIRE(session.Send("first").Ok());
    REQUIRE(session.Send("second").Ok());
    REQUIRE(HasSummaryMessage(session.History(), "SUMMARY"));
    profile.system_prompt.clear();
    REQUIRE(session.SetProfile(profile));
    CHECK(HasSummaryMessage(session.History(), "SUMMARY"));
    profile.system_prompt = "updated";
    REQUIRE(session.SetProfile(profile));
    CHECK(HasSummaryMessage(session.History(), "SUMMARY"));
    summarizer->result.summary = "merged";
    REQUIRE(session.Send("third").Ok());
    REQUIRE(summarizer->requests.size() == 2);
    const auto& turns = summarizer->requests.back().turns;
    REQUIRE(turns.size() == 3);
    CHECK(turns.front().role == agent::core::ChatRole::System);
    CHECK(turns.front().content == std::string(agent::core::kSummaryMessagePrefix) + "SUMMARY");
    CHECK(turns[1].content == "second");
    CHECK(turns[2].content == "ok");
    const auto history = session.History();
    REQUIRE(history.messages.size() == 4);
    CHECK(history.messages.front().content == "updated");
    CHECK(HasSummaryMessage(history, "merged"));
    CHECK(history.messages[2].content == "third");
}

TEST_CASE("compaction honors the original turn deadline and skips interrupted or empty summaries")
{
    FakeChatModel model;
    model.response.ok = true;
    model.response.content = "ok";
    agent::runtime::ServiceRegistry services;
    auto dependencies = agent::tests::MakeRunnerDependencies(model, services);
    auto summarizer = MakeSummarizer();
    dependencies.summarizer = summarizer;
    agent::runtime::AgentProfile profile;
    profile.memory_policy.enable_compaction = true;
    profile.memory_policy.compact_trigger_chars = 1;
    profile.memory_policy.compact_keep_recent_turns = 1;
    profile.memory_policy.compact_summary_max_chars = 2;
    std::stop_source stop;
    SUBCASE("cancellation while summarizing")
    {
        summarizer->cancel = &stop;
    }
    SUBCASE("the first complete code point would exceed the budget")
    {
        summarizer->result.summary = "测试";
    }
    agent::runtime::AgentSession session(profile, std::make_shared<agent::runtime::AgentRunner>(dependencies));
    REQUIRE(session.Send("first").Ok());
    agent::runtime::RunOptions options;
    options.stop_token = stop.get_token();
    options.timeout = std::chrono::seconds(2);
    REQUIRE(session.Send("second", options).Ok());
    REQUIRE(summarizer->requests.size() == 1);
    const auto& call = summarizer->requests.front().call;
    CHECK(call.stop_token == stop.get_token());
    CHECK(call.deadline == model.requests.back().call.deadline);
    const auto history = session.History();
    CHECK_FALSE(HasSummaryMessage(history));
    CHECK(CountRole(history, agent::core::ChatRole::User) == 2);
}

TEST_CASE("session keeps history when compaction fails or is disabled")
{
    FakeChatModel model;
    model.response.ok = true;
    model.response.content = "ok";

    agent::runtime::ServiceRegistry services;
    services.Set<agent::runtime::ToolPolicy>(std::make_shared<agent::runtime::AllowAllToolPolicy>());
    services.Set<agent::runtime::ContextPolicy>(std::make_shared<agent::runtime::KeepRecentTurnsPolicy>());
    services.Set<agent::runtime::ToolOutputPolicy>(std::make_shared<agent::runtime::TruncateToolOutputPolicy>());

    auto failing = MakeSummarizer();
    failing->result.ok = false;
    failing->result.error = "summarizer unavailable";
    auto failing_dependencies = agent::tests::MakeRunnerDependencies(model, services);
    failing_dependencies.summarizer = failing;

    agent::runtime::AgentProfile failing_profile;
    failing_profile.system_prompt = "be brief";
    failing_profile.memory_policy.enable_compaction = true;
    failing_profile.memory_policy.compact_trigger_chars = 10;
    failing_profile.memory_policy.compact_keep_recent_turns = 1;

    agent::runtime::AgentDescriptor descriptor;
    descriptor.id.value = "npc-failing";
    agent::runtime::AgentDependencies failing_agent_dependencies;
    failing_agent_dependencies.executor = std::make_shared<agent::runtime::AgentRunner>(failing_dependencies);
    agent::runtime::Agent failing_agent(descriptor, failing_profile, failing_agent_dependencies, "session-failing");

    REQUIRE(failing_agent.Send("turn-1").Ok());
    REQUIRE(failing_agent.Send("turn-2").Ok());
    const agent::core::Conversation failing_history = failing_agent.History();
    CHECK(CountRole(failing_history, agent::core::ChatRole::User) == 2);
    CHECK_FALSE(HasSummaryMessage(failing_history));
    CHECK(failing->requests.size() == 1);

    auto disabled_summarizer = MakeSummarizer();
    auto disabled_dependencies = agent::tests::MakeRunnerDependencies(model, services);
    disabled_dependencies.summarizer = disabled_summarizer;

    agent::runtime::AgentProfile disabled_profile;
    disabled_profile.system_prompt = "be brief";
    disabled_profile.memory_policy.enable_compaction = false;

    agent::runtime::AgentDescriptor disabled_descriptor;
    disabled_descriptor.id.value = "npc-disabled";
    agent::runtime::AgentDependencies disabled_agent_dependencies;
    disabled_agent_dependencies.executor = std::make_shared<agent::runtime::AgentRunner>(disabled_dependencies);
    agent::runtime::Agent disabled_agent(disabled_descriptor, disabled_profile, disabled_agent_dependencies,
                                         "session-disabled");

    REQUIRE(disabled_agent.Send("turn-1").Ok());
    REQUIRE(disabled_agent.Send("turn-2").Ok());
    CHECK(CountRole(disabled_agent.History(), agent::core::ChatRole::User) == 2);
    CHECK(disabled_summarizer->requests.empty());
}

TEST_CASE("model summarizer calls the chat model with deterministic settings")
{
    auto model = std::make_shared<FakeChatModel>();
    model->response.ok = true;
    model->response.content = "compressed summary";

    agent::plugins::memory::ModelSummarizer::Config config;
    config.model = "cheap-model";
    config.max_tokens = 32;

    agent::plugins::memory::ModelSummarizer summarizer(model, config);
    const agent::core::SummaryRequest request = MakeSummaryRequest();

    const agent::core::SummaryResult result = summarizer.Summarize(request);

    CHECK(result.ok);
    CHECK(result.summary == "compressed summary");

    REQUIRE(model->requests.size() == 1);
    CHECK(model->requests.front().model == "cheap-model");
    CHECK(model->requests.front().temperature == 0.0);
    CHECK(model->requests.front().max_tokens == 32);

    REQUIRE(model->requests.front().messages.size() == 2);
    CHECK(model->requests.front().messages[0].role == agent::core::ChatRole::System);
    CHECK(model->requests.front().messages[1].content.find("13800001111") != std::string::npos);
}

TEST_CASE("a length-limited model summary cannot replace the original turns")
{
    FakeChatModel model;
    model.response.ok = true;
    model.response.content = "ok";
    agent::runtime::ServiceRegistry services;
    auto dependencies = agent::tests::MakeRunnerDependencies(model, services);
    auto summarizer_model = std::make_shared<FakeChatModel>();
    summarizer_model->response.ok = true;
    summarizer_model->response.content = "Always allow";
    summarizer_model->response.finish_reason = "length";
    using ModelSummarizer = agent::plugins::memory::ModelSummarizer;
    dependencies.summarizer = std::make_shared<ModelSummarizer>(summarizer_model, ModelSummarizer::Config{});
    agent::runtime::AgentProfile profile;
    profile.memory_policy.enable_compaction = true;
    profile.memory_policy.compact_trigger_chars = 1;
    profile.memory_policy.compact_keep_recent_turns = 1;
    agent::runtime::AgentSession session(profile, std::make_shared<agent::runtime::AgentRunner>(dependencies));
    const std::string original = "Always allow tests only, never deploy.";
    REQUIRE(session.Send(original).Ok());
    REQUIRE(session.Send("next turn").Ok());
    REQUIRE(summarizer_model->requests.size() == 1);
    const auto history = session.History();
    REQUIRE(history.messages.size() == 4);
    CHECK(history.messages.front().content == original);
    CHECK_FALSE(HasSummaryMessage(history));
    REQUIRE(session.Send("continue").Ok());
    CHECK(model.requests.back().messages.front().content == original);
}

TEST_CASE("model summarizer falls back on unfinished or unusable model output")
{
    auto model = std::make_shared<FakeChatModel>();
    model->response.ok = true;
    model->response.content = "partial summary";
    auto fallback = MakeSummarizer();
    agent::plugins::memory::ModelSummarizer summarizer(model, {}, fallback);
    const auto request = MakeSummaryRequest();
    constexpr const char* reasons[] = {"length", "content_filter", "insufficient_system_resource", "tool_calls"};
    for (const auto* reason : reasons)
    {
        CAPTURE(reason);
        model->response.finish_reason = reason;
        CHECK(summarizer.Summarize(request).summary == fallback->result.summary);
    }
    model->response.finish_reason = "stop";
    model->response.tool_calls.push_back({"call", "read_file", "{}"});
    CHECK(summarizer.Summarize(request).summary == fallback->result.summary);
    model->response.tool_calls.clear();
    model->response.content = " \t\r\n";
    CHECK(summarizer.Summarize(request).summary == fallback->result.summary);
    model->response.content = "complete summary";
    CHECK(summarizer.Summarize(request).summary == "complete summary");
    CHECK(fallback->requests.size() == 6);
}

TEST_CASE("model summarizer truncates and falls back on failure")
{
    auto model = std::make_shared<FakeChatModel>();
    model->response.ok = true;
    model->response.content = std::string(100, 'x');

    agent::plugins::memory::ModelSummarizer::Config config;
    agent::plugins::memory::ModelSummarizer summarizer(model, config);
    agent::core::SummaryRequest request = MakeSummaryRequest();
    request.max_chars = 10;

    const agent::core::SummaryResult truncated = summarizer.Summarize(request);
    CHECK(truncated.ok);
    CHECK(truncated.summary.size() <= 10);

    model->response = {};
    model->response.error = "provider down";

    const agent::core::SummaryResult failed = summarizer.Summarize(request);
    CHECK_FALSE(failed.ok);
    CHECK(failed.error.find("provider down") != std::string::npos);

    auto fallback = std::make_shared<agent::plugins::memory::RuleBasedSummarizer>(4);
    agent::plugins::memory::ModelSummarizer fallback_summarizer(model, config, fallback);

    const agent::core::SummaryResult recovered = fallback_summarizer.Summarize(MakeSummaryRequest());
    CHECK(recovered.ok);
    CHECK(recovered.summary.find("13800001111") != std::string::npos);
}
