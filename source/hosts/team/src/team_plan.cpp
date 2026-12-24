#include "agent/hosts/team/team_plan.h"

#include <fstream>
#include <set>
#include <stdexcept>
#include <utility>

#include <nlohmann/json.hpp>

#include "review_contract.h"

namespace agent::hosts::team
{
namespace
{

void CheckRoster(const TeamRoster& roster)
{
    if (roster.verifiers.empty())
    {
        throw std::invalid_argument("at least one verifier is required");
    }
    std::set<std::string> names;
    const auto check = [&](const std::string& name)
    {
        if (name.empty() ||
            name.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-") !=
                std::string::npos ||
            !names.insert(name).second)
        {
            throw std::invalid_argument("invalid or duplicate team member id");
        }
    };
    for (const auto& name : roster.verifiers)
    {
        check(name);
    }
    check(roster.reviewer);
    check(roster.builder);
}

} // namespace

TeamRoster LoadRoster(const std::filesystem::path& file)
{
    std::ifstream input(file);
    if (!input)
    {
        throw std::invalid_argument("cannot open roster");
    }
    const auto config = nlohmann::json::parse(input);
    if (!config.is_object() || config.size() != 4 || !config.contains("schema_version") ||
        !config.at("schema_version").is_number_integer() || config.at("schema_version") != 1)
    {
        throw std::invalid_argument("expected a version 1 roster");
    }
    TeamRoster roster;
    config.at("verifiers").get_to(roster.verifiers);
    config.at("reviewer").get_to(roster.reviewer);
    config.at("builder").get_to(roster.builder);
    CheckRoster(roster);
    return roster;
}

TeamPlan::TeamPlan(TeamRoster roster, ModelFactory factory)
    : m_roster(std::move(roster))
{
    CheckRoster(m_roster);
    if (!factory)
    {
        throw std::invalid_argument("missing team model factory");
    }
    assembly::CapabilityCatalog catalog;
    const std::string roles[] = {"qa", "lead", "builder"};
    for (const auto& role : roles)
    {
        const assembly::Provider provider{"model." + role};
        catalog.AddModel(provider,
                         [factory, role](const assembly::AgentDefinition& definition)
                         {
                             return factory(role, definition.id);
                         });
    }
    const assembly::Provider validator{"validation.delivery"};
    catalog.AddValidator(validator, ReviewValidator);
    catalog.Freeze();
    const auto resolve = [&](const std::string& id, const std::string& role)
    {
        assembly::AgentDefinition definition;
        definition.id = id;
        definition.profile = ReviewProfile(role);
        definition.providers = {{"model." + role}, {"validation.delivery"}};
        m_plans.push_back(catalog.Resolve(std::move(definition)));
    };
    for (const auto& verifier : m_roster.verifiers)
    {
        resolve(verifier, "qa");
    }
    resolve(m_roster.reviewer, "lead");
    resolve(m_roster.builder, "builder");
}

std::string TeamPlan::Describe() const
{
    std::string output;
    for (const auto& plan : m_plans)
    {
        output += plan.Describe();
    }
    return output;
}

bool TeamPlan::Activate(ReviewTeam& team) const
{
    auto& world = team.World();
    if (!world.Idle() || team.Roster() != m_roster)
    {
        return false;
    }
    std::vector<orchestration::AgentWorld::Binding> bindings;
    bindings.reserve(m_plans.size());
    try
    {
        for (const auto& plan : m_plans)
        {
            bindings.push_back({plan.Definition().id, plan.Create()});
        }
    }
    catch (...)
    {
        while (!bindings.empty())
        {
            bindings.pop_back();
        }
        throw;
    }
    return world.ReplaceBindings(std::move(bindings));
}

} // namespace agent::hosts::team
