#pragma once

#include <any>
#include <cstdint>
#include <initializer_list>
#include <map>
#include <optional>
#include <stop_token>
#include <string>
#include <typeindex>
#include <unordered_map>
#include <utility>
#include <vector>

namespace agent::orchestration
{

/// 进程内的实体句柄。跨 World 或销毁后重建的同名实体不相等。
struct Entity
{
    std::string id;
    std::uint64_t generation = 0;
    std::uint64_t world_id = 0;

    bool operator==(const Entity&) const = default;
};

/// 每个 World 在宿主线程独占一份。组件按值复制，组件内的资源引用仍遵循其自身的复制语义。
class EntityStore
{
  public:
    EntityStore();
    ~EntityStore();
    EntityStore(const EntityStore&) = delete;
    EntityStore& operator=(const EntityStore&) = delete;
    EntityStore(EntityStore&&) = delete;
    EntityStore& operator=(EntityStore&&) = delete;

    Entity Create(std::string id);
    bool Alive(const Entity& entity) const;
    bool Destroy(const Entity& entity);
    /// 仅在宿主线程获取，worker 可保存此 token。实体失效时请求停止，未知句柄返回空 token。
    std::stop_token Lifetime(const Entity& entity) const;

    template <typename T> bool Set(const Entity& entity, T value)
    {
        if (!Alive(entity))
        {
            return false;
        }
        m_tables[typeid(T)].insert_or_assign(entity.id, std::make_any<T>(std::move_if_noexcept(value)));
        return true;
    }

    template <typename T> bool Erase(const Entity& entity)
    {
        const auto table = m_tables.find(typeid(T));
        return table != m_tables.end() && Alive(entity) && table->second.erase(entity.id) != 0;
    }

    template <typename T> std::optional<T> Read(const Entity& entity) const
    {
        const auto* table = FindTable(typeid(T));
        if (!table || !Alive(entity))
        {
            return std::nullopt;
        }
        const auto entry = table->find(entity.id);
        if (entry == table->end())
        {
            return std::nullopt;
        }
        return std::any_cast<const T&>(entry->second);
    }

    /// 返回同时拥有指定组件的实体，按 id 排序。Query<> 返回所有存活实体。
    template <typename... Ts> std::vector<Entity> Query() const
    {
        return QueryTables({FindTable(typeid(Ts))...});
    }

  private:
    struct Record
    {
        std::uint64_t generation;
        mutable std::stop_source stop{std::nostopstate};
    };

    const Record* Find(const Entity& entity) const;
    using Table = std::map<std::string, std::any>;
    const Table* FindTable(std::type_index type) const;
    std::vector<Entity> QueryTables(std::initializer_list<const Table*> tables) const;

    const std::uint64_t m_world_id;
    std::uint64_t m_generation = 0;
    std::map<std::string, Record> m_live;
    std::unordered_map<std::type_index, Table> m_tables;
};

} // namespace agent::orchestration
