add_library(agent_cli_lib
    src/agent_factory.cpp
    src/cli_commands.cpp
    src/cli_config.cpp
    src/cli_options.cpp
    src/host_runner.cpp
    src/host_services.cpp
    src/platform_transport.cpp
    src/run_loop.cpp
)

target_include_directories(agent_cli_lib
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
)

target_link_libraries(agent_cli_lib
    PUBLIC
        agent_core
        agent_model
        agent_transport
        agent_runtime
        agent_host_common
    PRIVATE
        agent_memory
        agent_metrics
        agent_traces
        agent_third_party
)

if(AGENT_CORE_BUILD_ORCHESTRATION)
    target_sources(agent_cli_lib PRIVATE src/team_console.cpp src/team_session.cpp src/team_setup.cpp)
    target_link_libraries(agent_cli_lib PRIVATE agent_review_team agent_world_host agent_organization_host)
    target_compile_definitions(agent_cli_lib PRIVATE AGENT_CLI_HAS_TEAMS=1)
    if(TARGET agent_acp_host)
        target_link_libraries(agent_cli_lib PRIVATE agent_acp_host)
        target_compile_definitions(agent_cli_lib PRIVATE AGENT_CLI_HAS_ACP=1)
    endif()
endif()

add_executable(agent-cli
    src/main.cpp
)

target_link_libraries(agent-cli PRIVATE agent_cli_lib agent_metrics)

if(WIN32)
    target_link_libraries(agent-cli PRIVATE shell32)
endif()

# 统一输出到 build/<preset>/bin/<config>/，避免模块目录调整影响可执行文件路径
set_target_properties(agent-cli PROPERTIES
    FOLDER "Source/Hosts/CLI"
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
)

set_target_properties(agent_cli_lib PROPERTIES FOLDER "Source/Hosts/CLI")

# 共享默认配置随构建复制到 exe 同目录；config.local.json 由本机自行覆盖
if(EXISTS "${CMAKE_SOURCE_DIR}/resources/config.json")
    add_custom_command(TARGET agent-cli POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy_if_different
            "${CMAKE_SOURCE_DIR}/resources/config.json"
            "$<TARGET_FILE_DIR:agent-cli>/config.json"
    )
endif()
