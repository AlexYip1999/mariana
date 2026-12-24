#include <doctest/doctest.h>

#include <memory>
#include <stdexcept>
#include <stop_token>
#include <string>
#include <vector>

#include "agent/orchestration/entity_store.h"

namespace
{
using agent::orchestration::Entity;
using agent::orchestration::EntityStore;

struct Stock
{
    int count;
};

struct Active
{};

TEST_CASE("entity handles distinguish worlds and generations of the same id")
{
    EntityStore first;
    EntityStore second;
    CHECK_THROWS_AS(first.Create(""), std::invalid_argument);
    CHECK_FALSE(first.Alive(Entity{}));
    const auto old = first.Create("merchant");
    CHECK_THROWS_AS(first.Create("merchant"), std::invalid_argument);
    const auto other = second.Create("merchant");
    CHECK(old != other);
    CHECK(old.world_id != other.world_id);
    REQUIRE(first.Set(old, Stock{3}));
    CHECK_FALSE(first.Set(other, Stock{5}));
    CHECK_FALSE(first.Erase<Stock>(other));
    CHECK_FALSE(first.Read<Stock>(other));
    CHECK_FALSE(first.Destroy(other));
    CHECK_FALSE(first.Lifetime(other).stop_possible());
    CHECK(first.Read<Stock>(old)->count == 3);

    REQUIRE(first.Destroy(old));
    const auto current = first.Create(old.id);
    CHECK(current.generation != old.generation);
    CHECK_FALSE(first.Read<Stock>(current));
    REQUIRE(first.Set(current, Stock{8}));
    CHECK_FALSE(first.Alive(old));
    CHECK_FALSE(first.Read<Stock>(old));
    CHECK_FALSE(first.Set(old, Stock{1}));
    CHECK_FALSE(first.Erase<Stock>(old));
    CHECK_FALSE(first.Destroy(old));
    CHECK(first.Read<Stock>(current)->count == 8);
}

TEST_CASE("component reads and membership queries return independent snapshots")
{
    EntityStore store;
    const auto z = store.Create("z");
    const auto a = store.Create("a");
    const auto b = store.Create("b");
    const auto empty = store.Create("unused");
    const std::vector<Entity> all{a, b, empty, z};
    CHECK(store.Query<>() == all);
    CHECK(store.Query<Stock>().empty());
    REQUIRE(store.Set(z, Stock{5}));
    REQUIRE(store.Set(a, Stock{3}));
    REQUIRE(store.Set(b, Stock{8}));
    CHECK((store.Query<Stock, Active>().empty()));
    REQUIRE(store.Set(z, Active{}));
    REQUIRE(store.Set(a, Active{}));
    const std::vector<Entity> eligible{a, z};
    const auto snapshot = store.Query<Stock, Active>();
    CHECK(snapshot == eligible);
    CHECK((store.Query<Active, Stock>() == eligible));
    auto stock = store.Read<Stock>(a);
    REQUIRE(stock);
    stock->count = 12;
    CHECK(store.Read<Stock>(a)->count == 3);
    REQUIRE(store.Set(a, Stock{1}));
    CHECK(stock->count == 12);
    CHECK(store.Read<Stock>(a)->count == 1);
    REQUIRE(store.Erase<Active>(a));
    CHECK_FALSE(store.Erase<Active>(a));
    CHECK((store.Query<Stock, Active>() == std::vector<Entity>{z}));
    REQUIRE(store.Destroy(z));
    CHECK((store.Query<Stock, Active>().empty()));
    CHECK(snapshot == eligible);
    CHECK(store.Alive(empty));
}

TEST_CASE("destroy detaches components before notifying workers and never reuses a stop token")
{
    EntityStore store;
    const auto old = store.Create("slot");
    REQUIRE(store.Set(old, Active{}));
    const auto token = store.Lifetime(old);
    REQUIRE(token.stop_possible());
    CHECK(store.Lifetime(old) == token);
    CHECK_FALSE(token.stop_requested());
    bool detached = false;
    std::stop_callback callback(token,
                                [&]
                                {
                                    detached = !store.Alive(old) && store.Query<Active>().empty();
                                });
    REQUIRE(store.Destroy(old));
    CHECK(detached);
    CHECK(token.stop_requested());
    CHECK_FALSE(store.Lifetime(old).stop_possible());
    const auto current = store.Create(old.id);
    const auto fresh = store.Lifetime(current);
    CHECK(fresh != token);
    CHECK_FALSE(fresh.stop_requested());
}

TEST_CASE("store teardown stops all outstanding lifetime tokens and releases component values")
{
    std::stop_token one;
    std::stop_token two;
    std::weak_ptr<int> resource;
    {
        EntityStore store;
        const auto a = store.Create("a");
        const auto b = store.Create("b");
        const auto value = std::make_shared<int>(7);
        resource = value;
        REQUIRE(store.Set(a, value));
        one = store.Lifetime(a);
        two = store.Lifetime(b);
        CHECK(one != two);
    }
    CHECK(one.stop_requested());
    CHECK(two.stop_requested());
    CHECK(resource.expired());
}

} // namespace
