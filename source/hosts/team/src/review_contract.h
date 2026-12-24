#pragma once

#include <memory>
#include <string>
#include <utility>

#include "agent/runtime/agent_profile.h"
#include "agent/runtime/json_answer_validator.h"

namespace agent::hosts::team
{

inline runtime::AgentProfile ReviewProfile(const std::string& role)
{
    runtime::AgentProfile profile;
    profile.model = "offline";
    profile.system_prompt = "Role: " + role + ". Return the order, revision, artifact, decision and evidence as JSON.";
    return profile;
}

inline std::shared_ptr<runtime::Validator> ReviewValidator()
{
    runtime::JsonAnswerValidator::Config contract;
    contract.required_keys = {"order", "revision", "artifact", "decision", "evidence"};
    return std::make_shared<runtime::JsonAnswerValidator>(std::move(contract));
}

} // namespace agent::hosts::team
