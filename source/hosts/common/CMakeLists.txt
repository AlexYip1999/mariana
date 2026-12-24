add_library(agent_host_common
    src/tool_catalog.cpp
)

target_include_directories(agent_host_common
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
)

target_link_libraries(agent_host_common
    PUBLIC agent_runtime
    PRIVATE agent_tools
)

if(AGENT_CORE_BUILD_ASSEMBLY)
    target_sources(agent_host_common PRIVATE src/workspace_plan.cpp)
    target_link_libraries(agent_host_common PUBLIC agent_assembly)
    target_compile_definitions(agent_host_common PUBLIC AGENT_HAS_ASSEMBLY=1)
endif()

set_target_properties(agent_host_common PROPERTIES FOLDER "Source/Hosts/Common")
