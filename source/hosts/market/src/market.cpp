#include "agent/hosts/market/market.h"

#include <string>

namespace agent::hosts::market
{

namespace
{
using orchestration::Admission;
using orchestration::Reaction;

Reaction ApplyStock(orchestration::AgentWorld& world, const StockChanged& event)
{
    auto& entities = world.Entities();
    auto stock = entities.Read<Inventory>(event.merchant);
    if (!stock || event.units < 0 || event.revision == 0)
    {
        return Reaction::Rejected;
    }
    if (event.revision <= stock->revision)
    {
        return event.revision == stock->revision && event.units != stock->units ? Reaction::Rejected
                                                                                : Reaction::Applied;
    }

    const auto policy = entities.Read<ReorderPolicy>(event.merchant);
    const bool low = policy && event.units < policy->threshold;
    if (policy && low != (stock->units < policy->threshold))
    {
        // 在提交库存变更前确保跨阈值事件入队。两次跨越即使发生在同一批，也各自可观察。
        const auto key = "threshold/" + event.merchant.id + "/" + std::to_string(event.merchant.generation) + "/" +
                         std::to_string(event.revision);
        const auto status = world.Publish(key, ThresholdCrossed{event.merchant, event.revision, low});
        if (status == Admission::Full)
        {
            return Reaction::Retry;
        }
        if (status != Admission::Accepted)
        {
            return Reaction::Rejected;
        }
        stock->shortage_since = low ? event.revision : 0;
    }

    stock->units = event.units;
    stock->revision = event.revision;
    if (!low)
    {
        stock->shortage_since = 0;
        entities.Erase<PurchaseOrder>(event.merchant);
    }
    entities.Set(event.merchant, *stock);
    return Reaction::Applied;
}

Reaction Restock(orchestration::EntityStore& entities, const ThresholdCrossed& event)
{
    if (!event.low || event.revision == 0)
    {
        return Reaction::Applied;
    }
    // 出队时按完整实体句柄复查。恢复库存、撤销策略或重建商人都会使旧建议失效。
    const auto stock = entities.Read<Inventory>(event.merchant);
    const auto policy = entities.Read<ReorderPolicy>(event.merchant);
    if (!stock || !policy || stock->shortage_since != event.revision || stock->units >= policy->threshold ||
        entities.Read<PurchaseOrder>(event.merchant))
    {
        return Reaction::Applied;
    }
    if (stock->units < 0 || policy->target < policy->threshold)
    {
        return Reaction::Rejected;
    }
    entities.Set(event.merchant, PurchaseOrder{stock->revision, policy->target - stock->units});
    return Reaction::Applied;
}
} // namespace

void InstallMarketRules(orchestration::AgentWorld& world)
{
    world.Subscribe<StockChanged>(
        [&world](const StockChanged& event)
        {
            return ApplyStock(world, event);
        });
    world.Subscribe<ThresholdCrossed>(
        [&world](const ThresholdCrossed& event)
        {
            return Restock(world.Entities(), event);
        });
}

} // namespace agent::hosts::market
