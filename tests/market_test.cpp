#include <doctest/doctest.h>

#include <vector>

#include "agent/hosts/market/market.h"

namespace
{
using namespace agent::hosts::market;
using namespace agent::orchestration;

struct MarketFixture
{
    int jobs = 0;
    std::vector<ThresholdCrossed> edges;
    AgentWorld world;
    EntityStore& entities;
    Entity merchant;

    MarketFixture()
        : world(
              [this](AgentWorld::Job)
              {
                  ++jobs;
                  return false;
              })
        , entities(world.Entities())
        , merchant(entities.Create("grocer"))
    {
        InstallMarketRules(world);
        entities.Set(merchant, Inventory{10});
        entities.Set(merchant, ReorderPolicy{5, 12});
        world.Subscribe<ThresholdCrossed>(
            [this](const ThresholdCrossed& edge)
            {
                edges.push_back(edge);
                return Reaction::Applied;
            });
    }
};

TEST_CASE_FIXTURE(MarketFixture, "market preserves both threshold crossings but skips orders when stock recovered")
{
    world.Publish("low", StockChanged{merchant, 1, 4});
    world.Publish("back", StockChanged{merchant, 2, 5});
    world.Pump();
    REQUIRE(edges.empty());
    CHECK(entities.Read<Inventory>(merchant)->units == 5);
    world.Pump();
    REQUIRE(edges.size() == 2);
    CHECK(edges.front().low);
    CHECK_FALSE(edges.back().low);
    CHECK_FALSE(entities.Read<PurchaseOrder>(merchant));
    CHECK(world.Idle());
    CHECK(jobs == 0);
}

TEST_CASE_FIXTURE(MarketFixture, "one shortage uses the latest stock and ignores duplicates and stale updates")
{
    const auto other = entities.Create("warehouse");
    entities.Set(other, Inventory{8});
    world.Publish("other", StockChanged{other, 1, 0});
    const StockChanged low{merchant, 3, 4};
    REQUIRE(world.Publish("low", low) == Admission::Accepted);
    CHECK(world.Publish("low", low) == Admission::Duplicate);
    world.Publish("same", low);
    world.Publish("less", StockChanged{merchant, 4, 1});
    world.Publish("stale", StockChanged{merchant, 2, 12});
    world.Publish("conflict", StockChanged{merchant, 4, 12});
    world.Pump();
    CHECK(world.EventReport("conflict")->failed == 1);
    world.Pump();
    const auto buyers = entities.Query<Inventory, PurchaseOrder>();
    REQUIRE(buyers.size() == 1);
    CHECK(buyers.front() == merchant);
    const auto order = entities.Read<PurchaseOrder>(merchant);
    REQUIRE(order.has_value());
    CHECK(order->revision == 4);
    CHECK(order->quantity == 11);

    world.Publish("still-low", StockChanged{merchant, 5, 0});
    world.Pump();
    CHECK(world.Idle());
    CHECK(edges.size() == 1);
    CHECK(entities.Read<PurchaseOrder>(merchant)->revision == 4);
    CHECK(jobs == 0);
}

TEST_CASE_FIXTURE(MarketFixture, "old shortage cannot act after policy revocation or merchant replacement")
{
    world.Publish("low", StockChanged{merchant, 1, 4});
    world.Pump();
    SUBCASE("policy removed")
    {
        REQUIRE(entities.Erase<ReorderPolicy>(merchant));
    }
    SUBCASE("same id and shortage on a new entity")
    {
        const auto previous = merchant;
        REQUIRE(entities.Destroy(previous));
        merchant = entities.Create(previous.id);
        entities.Set(merchant, Inventory{4, 1, 1});
        entities.Set(merchant, ReorderPolicy{5, 12});
        world.Publish("late", StockChanged{previous, 2, 0});
    }
    world.Pump();
    CHECK_FALSE(entities.Read<PurchaseOrder>(merchant));
    CHECK(entities.Read<Inventory>(merchant)->units == 4);
    CHECK(world.Idle());
    CHECK(jobs == 0);
}

TEST_CASE_FIXTURE(MarketFixture, "a previous shortage cannot be reused after recovery and a new drop")
{
    world.Publish("low", StockChanged{merchant, 1, 4});
    world.Publish("recover", StockChanged{merchant, 2, 9});
    world.Publish("again", StockChanged{merchant, 3, 2});
    world.Pump();
    world.Pump(1);
    CHECK_FALSE(entities.Read<PurchaseOrder>(merchant));
    world.Pump();
    REQUIRE(entities.Read<PurchaseOrder>(merchant).has_value());
    CHECK(entities.Read<PurchaseOrder>(merchant)->revision == 3);
    world.Publish("refill", StockChanged{merchant, 4, 10});
    world.Pump();
    world.Pump();
    CHECK_FALSE(entities.Read<PurchaseOrder>(merchant));
    CHECK(world.Idle());
    CHECK(jobs == 0);
}
} // namespace
