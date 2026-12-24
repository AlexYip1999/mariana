#include "agent/hosts/market/market.h"

#include <iostream>

int main()
{
    using namespace agent::hosts::market;
    using namespace agent::orchestration;

    int jobs = 0;
    AgentWorld world(
        [&](AgentWorld::Job)
        {
            ++jobs;
            return false;
        });
    InstallMarketRules(world);
    auto& entities = world.Entities();
    const auto merchant = entities.Create("grocer");
    entities.Set(merchant, Inventory{10});
    entities.Set(merchant, ReorderPolicy{5, 12});

    int crossings = 0;
    world.Subscribe<ThresholdCrossed>(
        [&](const ThresholdCrossed& event)
        {
            ++crossings;
            std::cout << event.merchant.id << " v" << event.revision << (event.low ? " low" : " recovered") << "\n";
            return Reaction::Applied;
        });

    world.Publish("sale", StockChanged{merchant, 1, 3});
    world.Publish("delivery", StockChanged{merchant, 2, 8});
    world.Pump();
    world.Pump();
    if (crossings != 2 || entities.Read<PurchaseOrder>(merchant))
    {
        return 1;
    }
    std::cout << "recovered before restock: 0 orders\n";

    world.Publish("next-sale", StockChanged{merchant, 3, 4});
    world.Publish("another-sale", StockChanged{merchant, 4, 2});
    world.Pump();
    world.Pump();
    const auto buyers = entities.Query<Inventory, PurchaseOrder>();
    const auto order = entities.Read<PurchaseOrder>(merchant);
    if (!world.Idle() || jobs != 0 || crossings != 3 || buyers.size() != 1 || !order || order->quantity != 10)
    {
        return 1;
    }
    std::cout << buyers.front().id << " v" << order->revision << " order " << order->quantity
              << " units (0 agent turns)\n";
    world.Close();
    return 0;
}
