#pragma once

#include <chrono>
#include <deque>
#include <map>
#include <memory>
#include <string>

#include "agent/hosts/reference/world_host.h"
#include "team_setup.h"

namespace agent::hosts::cli
{

class TeamView
{
  public:
    virtual ~TeamView() = default;
    virtual std::string Describe() const = 0;
    virtual std::string Dispatch(const std::string& id, const std::string& method, const std::string& text) = 0;
    virtual std::string Event(const std::string& event, const std::string& member, const std::string& method) = 0;
    virtual std::string Cancel(const std::string& id) = 0;
    virtual std::string Status(const std::string& id) = 0;
    virtual bool Wait(std::chrono::milliseconds timeout) = 0;
    virtual bool Successful() = 0;
};

// 只在 World 的宿主线程读写工单和历史。命令行拿到的是已经格式化的快照。
class TeamSession final : public TeamView
{
  public:
    TeamSession(std::string name, TeamSetup setup);

    std::string Describe() const override;
    std::string Dispatch(const std::string& id, const std::string& method, const std::string& text) override;
    std::string Event(const std::string& event, const std::string& member, const std::string& method) override;
    std::string Cancel(const std::string& id) override;
    std::string Status(const std::string& id) override;
    bool Wait(std::chrono::milliseconds timeout) override;
    bool Successful() override;

  private:
    void Record(const orchestration::CommandResult& result);
    std::string Snapshot(const std::string& id, bool detail) const;

    std::string m_name;
    TeamSetup m_setup;
    std::unique_ptr<team::ReviewTeam> m_team;
    std::map<std::string, std::deque<std::string>> m_history;
    std::size_t m_sequence = 0;
    // 最先关闭宿主，等待所有在途执行和订阅回调退出。
    reference::WorldHost m_host;
};

} // namespace agent::hosts::cli
