#include "agent/orchestration/entity_store.h"

#include <algorithm>
#include <atomic>
#include <stdexcept>

namespace agent::orchestration
{
namespace
{

std::uint64_t NewWorldId()
{
    static std::atomic<std::uint64_t> sequence{0};
    return ++sequence;
}

} // namespace

EntityStore::EntityStore()
    : m_world_id(NewWorldId())
{}

EntityStore::~EntityStore()
{
    // request_stop 会同步调用回调，先摘除全部实体和组件。
    decltype(m_live) retired;
    retired.swap(m_live);
    m_tables.clear();
    for (auto& [id, record] : retired)
    {
        record.stop.request_stop();
    }
}

Entity EntityStore::Create(std::string id)
{
    if (id.empty() || m_live.contains(id))
    {
        throw std::invalid_argument("entity id is empty or already in use: " + id);
    }
    // 按 World 递增，销毁后无需为旧 id 保留墓碑。
    if (m_generation == UINT64_MAX)
    {
        throw std::overflow_error("entity generations exhausted");
    }
    m_live.emplace(id, Record{++m_generation});
    return {std::move(id), m_generation, m_world_id};
}

const EntityStore::Record* EntityStore::Find(const Entity& entity) const
{
    if (entity.world_id != m_world_id)
    {
        return nullptr;
    }
    const auto found = m_live.find(entity.id);
    return found != m_live.end() && found->second.generation == entity.generation ? &found->second : nullptr;
}

bool EntityStore::Alive(const Entity& entity) const
{
    return Find(entity) != nullptr;
}

std::stop_token EntityStore::Lifetime(const Entity& entity) const
{
    const auto* record = Find(entity);
    if (!record)
    {
        return {};
    }
    if (!record->stop.stop_possible())
    {
        record->stop = std::stop_source{};
    }
    return record->stop.get_token();
}

bool EntityStore::Destroy(const Entity& entity)
{
    if (!Alive(entity))
    {
        return false;
    }
    auto retired = m_live.extract(entity.id);
    for (auto& [type, table] : m_tables)
    {
        table.erase(entity.id);
    }
    retired.mapped().stop.request_stop();
    return true;
}

const EntityStore::Table* EntityStore::FindTable(std::type_index type) const
{
    const auto found = m_tables.find(type);
    return found == m_tables.end() ? nullptr : &found->second;
}

std::vector<Entity> EntityStore::QueryTables(std::initializer_list<const Table*> tables) const
{
    std::vector<Entity> result;
    if (tables.size() == 0)
    {
        result.reserve(m_live.size());
        for (const auto& [id, record] : m_live)
        {
            result.push_back({id, record.generation, m_world_id});
        }
        return result;
    }

    // 只遍历最小的组件表，其他表仅按候选 id 检查。
    const Table* smallest = nullptr;
    for (const Table* table : tables)
    {
        if (!table || table->empty())
        {
            return result;
        }
        if (!smallest || table->size() < smallest->size())
        {
            smallest = table;
        }
    }
    for (const auto& [id, value] : *smallest)
    {
        const bool matches = std::all_of(tables.begin(), tables.end(),
                                         [&](const Table* table)
                                         {
                                             return table == smallest || table->contains(id);
                                         });
        if (matches)
        {
            result.push_back({id, m_live.at(id).generation, m_world_id});
        }
    }
    return result;
}

} // namespace agent::orchestration
