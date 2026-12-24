#pragma once

#include <iosfwd>
#include <string>
#include <vector>

namespace agent::hosts::cli
{
class CommandRegistry;

void RegisterTeamCommands(CommandRegistry& commands);
int RunTeamConsole(const std::vector<std::string>& args, std::istream& in, std::ostream& out, std::ostream& err);

} // namespace agent::hosts::cli
