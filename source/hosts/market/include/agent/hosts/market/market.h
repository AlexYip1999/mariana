#pragma once

#include <cstdint>

#include "agent/orchestration/agent_world.h"
#include "agent/orchestration/entity_store.h"

namespace agent::hosts::market
{

struct Inventory
{
    int units;
    std::uint64_t revision = 0;
    // 同一次缺货可包含多次库存变化，首次跌破阈值的修订号标识这次缺货。
    std::uint64_t shortage_since = 0;
};

struct ReorderPolicy
{
    int threshold;
    int target;
};

// 待处理的采购建议，只在宿主内记录，不产生外部交易。
struct PurchaseOrder
{
    std::uint64_t revision;
    int quantity;
};

struct StockChanged
{
    orchestration::Entity merchant;
    std::uint64_t revision;
    int units;

    bool operator==(const StockChanged&) const = default;
};

struct ThresholdCrossed
{
    orchestration::Entity merchant;
    std::uint64_t revision;
    bool low;

    bool operator==(const ThresholdCrossed&) const = default;
};

void InstallMarketRules(orchestration::AgentWorld& world);

} // namespace agent::hosts::market
