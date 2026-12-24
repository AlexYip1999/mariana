add_library(agent_organization_host STATIC src/session.cpp src/batch.cpp src/subteam.cpp
    src/dynamic_team.cpp src/decisions.cpp src/planner_adapter.cpp)
target_include_directories(agent_organization_host PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(agent_organization_host PUBLIC agent_organization agent_world_host agent_third_party)
if(TARGET agent_acp_host)
    target_link_libraries(agent_organization_host PRIVATE agent_acp_host)
    target_compile_definitions(agent_organization_host PRIVATE AGENT_HAS_ACP=1)
endif()
set_target_properties(agent_organization_host PROPERTIES FOLDER "Source/Hosts/Organization")

add_executable(agent-hub-host src/main.cpp)
target_link_libraries(agent-hub-host PRIVATE agent_organization_host)
set_target_properties(agent-hub-host PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    FOLDER "Source/Hosts/Organization"
)
