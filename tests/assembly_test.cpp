#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <memory>
#include <string>
#include <vector>

#include "agent/assembly/capability_catalog.h"
#include "agent/runtime/json_answer_validator.h"

namespace
{
using namespace agent::assembly;
namespace core = agent::core;
namespace runtime = agent::runtime;

class OfflineModel final : public core::ChatModel
{
  public:
    core::ChatResponse Chat(const core::ChatRequest& request) override
    {
        core::ChatResponse response;
        response.ok = true;
        response.content = request.tools.empty() ? "{}" : R"({"tool":")" + request.tools.at(0).name + R"("})";
        response.finish_reason = "stop";
        return response;
    }
};

class Inspect final : public core::Tool
{
  public:
    std::string Name() const override
    {
        return "inspect";
    }

    std::string Description() const override
    {
        return "Inspect status";
    }

    std::string ParametersJson() const override
    {
        return R"({"type":"object"})";
    }

    core::ToolResult Execute(const std::string&, const core::CallContext&) override
    {
        return {};
    }
};

AgentDefinition Reviewer()
{
    AgentDefinition definition;
    definition.id = "reviewer";
    definition.profile.model = "offline";
    definition.profile.system_prompt = "private instructions";
    definition.providers = {{"model", 2}};
    return definition;
}

TEST_CASE("a frozen plan resolves the selected graph without materializing services or printing prompts")
{
    CapabilityCatalog catalog;
    std::vector<std::string> built;
    const Provider model{"model", 2, {{"validation"}, {"missing", 1, true}}};
    const Provider validator{"validation", 1, {{"tools"}}};
    catalog.AddModel(model,
                     [&](const AgentDefinition&)
                     {
                         built.push_back("model");
                         return std::make_shared<OfflineModel>();
                     });
    catalog.AddValidator(validator,
                         [&]
                         {
                             built.push_back("validation");
                             return std::make_shared<runtime::JsonAnswerValidator>();
                         });
    const runtime::ToolDescriptor inspect{"inspect", "Inspect status"};
    const Provider tools{"tools"};
    catalog.AddTool(tools, inspect,
                    [&]
                    {
                        built.push_back("tools");
                        return std::make_shared<Inspect>();
                    });
    catalog.AddHostModel({"unused", 1, {{"unavailable"}}});

    auto definition = Reviewer();
    definition.profile.tool_names = {"inspect"};
    CHECK_THROWS(catalog.Resolve(definition, {"inspect"}));
    catalog.Freeze();
    CHECK_THROWS(catalog.AddHostModel({"late"}));
    const auto plan = catalog.Resolve(definition, {"inspect", "extra"});
    CHECK(plan.Describe().find(definition.profile.system_prompt) == std::string::npos);
    CHECK(plan.Describe().find("validation") != std::string::npos);
    CHECK(built.empty());
    definition.profile.tool_names.clear();

    auto first = plan.Create();
    const std::vector<std::string> expected{"tools", "validation", "model"};
    CHECK(built == expected);
    const auto result = first->Send("read");
    REQUIRE(result.Ok());
    CHECK(result.content == R"({"tool":"inspect"})");
    auto second = plan.Create();
    CHECK(first->SessionId() != second->SessionId());
    CHECK(built.size() == 6);
    CHECK_THROWS(plan.Create(std::make_shared<OfflineModel>()));
}

TEST_CASE("requirements fail closed for missing, conflicting and cyclic bindings")
{
    CapabilityCatalog catalog;
    catalog.AddHostModel({"model", 2});
    catalog.AddHostModel({"other"});
    catalog.AddHostModel({"broken", 1, {{"absent"}}});
    catalog.AddHostModel({"loop", 1, {{"loop"}}});
    const Provider checker{"validation", 2};
    catalog.AddValidator(checker,
                         []
                         {
                             return std::make_shared<runtime::JsonAnswerValidator>();
                         });
    catalog.Freeze();
    auto definition = Reviewer();
    SUBCASE("required dependency is absent")
    {
        definition.providers = {{"broken"}};
    }
    SUBCASE("dependency cycle")
    {
        definition.providers = {{"loop"}};
    }
    SUBCASE("two selected models")
    {
        definition.providers.push_back({"other"});
    }
    SUBCASE("required version mismatch")
    {
        definition.providers = {{"model", 1}};
    }
    SUBCASE("optional provider exists with the wrong version")
    {
        definition.providers.push_back({"validation", 1, true});
    }
    CHECK_THROWS(catalog.Resolve(definition));
}

TEST_CASE("host models require an explicit instance at creation")
{
    CapabilityCatalog catalog;
    catalog.AddHostModel({"model", 2});
    catalog.Freeze();
    const auto plan = catalog.Resolve(Reviewer());
    CHECK_THROWS(plan.Create());
    auto agent = plan.Create(std::make_shared<OfflineModel>());
    CHECK(agent->Send("test").Ok());
}

TEST_CASE("tool selection must agree with profile, host grants and scheduler capabilities")
{
    CapabilityCatalog catalog;
    catalog.AddHostModel({"model", 2});
    auto definition = Reviewer();
    definition.providers.push_back({"tools"});
    definition.profile.tool_names = {"inspect"};
    std::vector<std::string> allowed{"inspect"};
    runtime::ToolDescriptor descriptor{"inspect", "Inspect status"};
    const auto factory = []
    {
        return std::make_shared<Inspect>();
    };
    SUBCASE("not granted")
    {
        allowed.clear();
    }
    SUBCASE("not requested")
    {
        definition.profile.tool_names.clear();
    }
    SUBCASE("requested but not selected")
    {
        definition.providers.pop_back();
    }
    SUBCASE("duplicate tool names across providers")
    {
        catalog.AddTool({"other"}, descriptor, factory);
        definition.providers.push_back({"other"});
    }
    SUBCASE("side effects")
    {
        descriptor.side_effects = true;
    }
    SUBCASE("approval")
    {
        descriptor.approval = runtime::ToolApprovalMode::Required;
    }
    SUBCASE("host thread unavailable")
    {
        descriptor.thread_affinity = "host";
    }
    catalog.AddTool({"tools"}, descriptor, factory);
    catalog.Freeze();
    CHECK_THROWS(catalog.Resolve(definition, allowed));
}

TEST_CASE("the materialized tool must exist and match its declared name")
{
    CapabilityCatalog catalog;
    catalog.AddHostModel({"model", 2});
    auto definition = Reviewer();
    definition.providers.push_back({"tools"});
    definition.profile.tool_names = {"status"};
    runtime::ToolDescriptor descriptor{"status", "Read status"};
    descriptor.thread_affinity = "inline";
    CapabilityCatalog::ToolFactory factory;
    SUBCASE("missing product")
    {
        factory = []
        {
            return std::shared_ptr<core::Tool>();
        };
    }
    SUBCASE("different tool name")
    {
        factory = []
        {
            return std::make_shared<Inspect>();
        };
    }
    catalog.AddTool({"tools"}, descriptor, factory);
    catalog.Freeze();
    const auto plan = catalog.Resolve(definition, {"status"});
    CHECK_THROWS(plan.Create(std::make_shared<OfflineModel>()));
}
} // namespace
