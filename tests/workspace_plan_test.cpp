#include <doctest/doctest.h>

#include <filesystem>
#include <memory>
#include <string>

#include "agent/hosts/common/workspace_plan.h"
#include "agent/runtime/execution_id.h"

namespace
{
class WorkspaceModel final : public agent::core::ChatModel
{
  public:
    agent::core::ChatResponse Chat(const agent::core::ChatRequest& request) override
    {
        ++calls;
        requested_model = request.model;
        tools = request.tools.size();
        agent::core::ChatResponse response;
        response.ok = true;
        response.content = "ok";
        response.finish_reason = "stop";
        return response;
    }

    std::string requested_model;
    std::size_t tools = 0;
    int calls = 0;
};

TEST_CASE("the workspace definition preserves the host model default and creates isolated sessions")
{
    const auto plan = agent::hosts::common::ResolveWorkspacePlan();
    auto model = std::make_shared<WorkspaceModel>();
    auto first = plan.Create(model);
    auto second = plan.Create(model);
    CHECK(first->SessionId() != second->SessionId());
    CHECK(model->calls == 0);
    CHECK(first->Send("test").Ok());
    CHECK(model->calls == 1);
    CHECK(model->requested_model.empty());
    CHECK(model->tools == 3);
    CHECK(second->History().messages.empty());
}

TEST_CASE("workspace plans reject non-directories and do not bind to a vanished directory")
{
    namespace fs = std::filesystem;
    using agent::hosts::common::ResolveWorkspacePlan;
    CHECK_THROWS(ResolveWorkspacePlan(fs::path(__FILE__)));
    const auto root = fs::temp_directory_path() / ("mariana-plan-" + agent::runtime::ExecutionId::NewSession());
    REQUIRE(fs::create_directory(root));
    const auto plan = ResolveWorkspacePlan(root);
    REQUIRE(fs::remove(root));
    CHECK_THROWS(plan.Create(std::make_shared<WorkspaceModel>()));
}
} // namespace
