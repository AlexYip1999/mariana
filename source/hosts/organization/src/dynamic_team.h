#pragma once

#include "subteam.h"

namespace agent::hosts::organization
{
// Only used when at least one supervisor in the approved tree makes its own decisions.
MemberOptions::Endpoint MakeDynamicTeam(MemberOptions::Endpoint lead, const Delegate& root, const std::string& goal,
                                        const MemberOptions::Factory& factory, const Progress& progress = Progress());
} // namespace agent::hosts::organization
