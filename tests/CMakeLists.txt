add_executable(agent_core_tests
    smoke_test.cpp
    core_primitives_test.cpp
)
target_link_libraries(agent_core_tests PRIVATE agent_core agent_third_party)

add_executable(agent_transport_tests
    http_transport_test.cpp
)
target_include_directories(agent_transport_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(agent_transport_tests PRIVATE agent_transport agent_third_party)

add_executable(agent_model_tests
    openai_chat_model_test.cpp
)
target_include_directories(agent_model_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(agent_model_tests PRIVATE agent_model agent_third_party)

add_executable(agent_metrics_tests
    metrics_test.cpp
)
target_include_directories(agent_metrics_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(agent_metrics_tests PRIVATE agent_metrics agent_third_party)

add_executable(agent_runtime_tests
    runtime_test.cpp
    architecture_test.cpp
    dod_test.cpp
    validator_test.cpp
)
target_include_directories(agent_runtime_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(agent_runtime_tests PRIVATE agent_runtime agent_metrics agent_third_party)

add_executable(agent_tools_tests
    tools_test.cpp
)
target_include_directories(agent_tools_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(agent_tools_tests PRIVATE agent_tools agent_third_party)

add_executable(agent_cli_tests
    cli_test.cpp
    cli_options_test.cpp
    host_runner_test.cpp
)
target_include_directories(agent_cli_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(agent_cli_tests PRIVATE agent_cli_lib agent_metrics agent_tools agent_traces agent_third_party)

add_executable(agent_trace_tests
    trace_test.cpp
)
target_link_libraries(agent_trace_tests PRIVATE agent_traces agent_third_party)

add_executable(agent_host_reference_tests
    host_reference_test.cpp
)
target_include_directories(agent_host_reference_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(agent_host_reference_tests PRIVATE agent_host_reference agent_third_party)

add_executable(agent_memory_tests
    jsonl_memory_store_test.cpp
    memory_test.cpp
    session_memory_test.cpp
)
target_include_directories(agent_memory_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(agent_memory_tests PRIVATE agent_memory agent_runtime agent_third_party)

if(WIN32 OR AGENT_CORE_BUILD_ORCHESTRATION)
    find_program(AGENT_NODE_EXECUTABLE node)
    if(AGENT_NODE_EXECUTABLE)
        execute_process(COMMAND "${AGENT_NODE_EXECUTABLE}" --version OUTPUT_VARIABLE AGENT_NODE_VERSION
            OUTPUT_STRIP_TRAILING_WHITESPACE ERROR_QUIET TIMEOUT 5)
    endif()
endif()
if(WIN32 AND AGENT_NODE_EXECUTABLE AND AGENT_NODE_VERSION MATCHES "^v([0-9]+)" AND CMAKE_MATCH_1 GREATER_EQUAL 20)
    add_test(NAME agent_cli_memory
        COMMAND "${AGENT_NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/check_cli_memory.mjs" "$<TARGET_FILE:agent-cli>")
    set_tests_properties(agent_cli_memory PROPERTIES TIMEOUT 35)
endif()
if(AGENT_CORE_BUILD_ORCHESTRATION)
    if(AGENT_NODE_EXECUTABLE AND AGENT_NODE_VERSION MATCHES "^v([0-9]+)" AND CMAKE_MATCH_1 GREATER_EQUAL 22)
        add_test(NAME agent_hub COMMAND "${CMAKE_COMMAND}" -E env "MARIANA_HUB_HOST=$<TARGET_FILE:agent-hub-host>"
            "${AGENT_NODE_EXECUTABLE}" --test "${CMAKE_SOURCE_DIR}/apps/hub/tests/hub.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/projects.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/planner.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/dispatch.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/chat.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/member-resources.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/conversation.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/identity.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/native-team.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/subteams.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/resources.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/studio.test.mjs"
            "${CMAKE_SOURCE_DIR}/apps/hub/tests/organization-v2.test.mjs")
        set_tests_properties(agent_hub PROPERTIES TIMEOUT 45)
        if(TARGET agent_connectors)
            add_test(NAME agent_hub_acp COMMAND "${CMAKE_COMMAND}" -E env "MARIANA_HUB_HOST=$<TARGET_FILE:agent-hub-host>"
                "${AGENT_NODE_EXECUTABLE}" --test "${CMAKE_SOURCE_DIR}/apps/hub/tests/acp.test.mjs"
                "${CMAKE_SOURCE_DIR}/apps/hub/tests/chat-acp.test.mjs"
                "${CMAKE_SOURCE_DIR}/apps/hub/tests/verified-dispatch.test.mjs")
            set_tests_properties(agent_hub_acp PROPERTIES TIMEOUT 45)
            add_test(NAME agent_native_delegation COMMAND "${AGENT_NODE_EXECUTABLE}" --test
                "${CMAKE_SOURCE_DIR}/tests/native_codex.test.mjs"
                "${CMAKE_SOURCE_DIR}/tests/native_claude.test.mjs"
                "${CMAKE_SOURCE_DIR}/tests/native_dsh.test.mjs")
            set_tests_properties(agent_native_delegation PROPERTIES TIMEOUT 45)
        endif()
    endif()
    if(TARGET agent_connectors AND AGENT_NODE_EXECUTABLE AND AGENT_NODE_VERSION MATCHES "^v([0-9]+)" AND CMAKE_MATCH_1 GREATER_EQUAL 20)
        add_executable(agent_acp_lifecycle_tests acp_lifecycle_test.cpp)
        target_link_libraries(agent_acp_lifecycle_tests PRIVATE agent_connectors)
        set_target_properties(agent_acp_lifecycle_tests PROPERTIES FOLDER "Tests/Integrations/Connectors")
        add_test(NAME agent_acp_lifecycle
            COMMAND agent_acp_lifecycle_tests "${AGENT_NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/fixtures/acp-delay.mjs")
        set_tests_properties(agent_acp_lifecycle PROPERTIES TIMEOUT 30)
        add_test(NAME agent_acp_engines
            COMMAND "${AGENT_NODE_EXECUTABLE}" --test "${CMAKE_CURRENT_SOURCE_DIR}/engines.test.mjs")
        add_test(NAME agent_acp_offline
            COMMAND "${AGENT_NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/check_acp.mjs" "$<TARGET_FILE:agent-acp>")
        add_test(NAME agent_cli_team_acp
            COMMAND "${AGENT_NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/check_team_acp.mjs" "$<TARGET_FILE:agent-cli>")
        set_tests_properties(agent_acp_engines agent_acp_offline agent_cli_team_acp PROPERTIES TIMEOUT 60)
    endif()
endif()
if(WIN32)
    add_executable(agent_transport_winhttp_tests
        winhttp_transport_test.cpp
    )
    target_link_libraries(agent_transport_winhttp_tests PRIVATE agent_transport agent_third_party ws2_32)
    target_compile_definitions(agent_transport_winhttp_tests PRIVATE NOMINMAX)
endif()

# Solution Explorer 分组；不影响构建/ctest。
set_target_properties(agent_core_tests PROPERTIES FOLDER "Tests/Core")
set_target_properties(agent_transport_tests PROPERTIES FOLDER "Tests/Integrations/Transport")
set_target_properties(agent_model_tests PROPERTIES FOLDER "Tests/Integrations/Model")
set_target_properties(agent_metrics_tests PROPERTIES FOLDER "Tests/Plugins/Metrics")
set_target_properties(agent_runtime_tests PROPERTIES FOLDER "Tests/Runtime")
set_target_properties(agent_tools_tests PROPERTIES FOLDER "Tests/Plugins/Tools")
set_target_properties(agent_cli_tests PROPERTIES FOLDER "Tests/Hosts")
set_target_properties(agent_trace_tests PROPERTIES FOLDER "Tests/Plugins/Traces")
set_target_properties(agent_host_reference_tests PROPERTIES FOLDER "Tests/Hosts")
set_target_properties(agent_memory_tests PROPERTIES FOLDER "Tests/Plugins/Memory")
if(WIN32)
    set_target_properties(agent_transport_winhttp_tests PROPERTIES FOLDER "Tests/Integrations/Transport")
endif()

add_test(NAME agent_core_tests COMMAND agent_core_tests)
add_test(NAME agent_transport_tests COMMAND agent_transport_tests)
add_test(NAME agent_model_tests COMMAND agent_model_tests)
add_test(NAME agent_metrics_tests COMMAND agent_metrics_tests)
add_test(NAME agent_runtime_tests COMMAND agent_runtime_tests)
add_test(NAME agent_tools_tests COMMAND agent_tools_tests)
add_test(NAME agent_cli_tests COMMAND agent_cli_tests)
add_test(NAME agent_trace_tests COMMAND agent_trace_tests)
add_test(NAME agent_host_reference_tests COMMAND agent_host_reference_tests)
add_test(NAME agent_memory_tests COMMAND agent_memory_tests)
if(AGENT_CORE_BUILD_ASSEMBLY)
    add_executable(agent_assembly_tests assembly_test.cpp workspace_plan_test.cpp)
    target_link_libraries(agent_assembly_tests PRIVATE agent_assembly agent_host_common agent_third_party)
    set_target_properties(agent_assembly_tests PROPERTIES FOLDER "Tests/Assembly")
    add_test(NAME agent_assembly_tests COMMAND agent_assembly_tests)
    add_test(NAME agent_workspace_plan
        COMMAND ${CMAKE_COMMAND} "-DCLI=$<TARGET_FILE:agent-cli>" "-DEVAL=$<TARGET_FILE:agent-eval>"
            -P "${CMAKE_CURRENT_SOURCE_DIR}/check_workspace_plan.cmake")
    set_tests_properties(agent_workspace_plan PROPERTIES TIMEOUT 15)
endif()
if(AGENT_CORE_BUILD_ORCHESTRATION)
    target_compile_definitions(agent_cli_tests PRIVATE AGENT_CLI_TEST_TEAMS=1)
    add_test(NAME agent_cli_team_script
        COMMAND agent-cli --team --script "${CMAKE_SOURCE_DIR}/resources/team-demo.txt")
    set_tests_properties(agent_cli_team_script PROPERTIES TIMEOUT 20)
    add_test(NAME agent_cli_org_script COMMAND agent-cli --team --script "${CMAKE_SOURCE_DIR}/resources/org-demo.txt")
    set_tests_properties(agent_cli_org_script PROPERTIES TIMEOUT 20 WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}")
    add_executable(agent_organization_session_tests organization_session_test.cpp
        dynamic_team_test.cpp decisions_test.cpp)
    target_link_libraries(agent_organization_session_tests PRIVATE agent_organization_host)
    set_target_properties(agent_organization_session_tests PROPERTIES FOLDER "Tests/Orchestration")
    add_test(NAME agent_organization_session_tests COMMAND agent_organization_session_tests)
    set_tests_properties(agent_organization_session_tests PROPERTIES TIMEOUT 30)
    add_executable(agent_orchestration_tests workflow_test.cpp agent_world_test.cpp review_team_test.cpp entity_store_test.cpp
        market_test.cpp endpoint_test.cpp multi_order_test.cpp world_host_test.cpp)
    target_link_libraries(agent_orchestration_tests PRIVATE agent_review_team agent_market agent_world_host agent_third_party)
    set_target_properties(agent_orchestration_tests PROPERTIES FOLDER "Tests/Orchestration")
    add_test(NAME agent_orchestration_tests COMMAND agent_orchestration_tests)
    set_tests_properties(agent_orchestration_tests PROPERTIES TIMEOUT 30)
    add_test(NAME agent_team_demo COMMAND agent-team-demo)
    add_test(NAME agent_mixed_demo COMMAND agent-mixed-demo)
    add_test(NAME agent_market_demo COMMAND agent-market-demo)
    if(AGENT_CORE_BUILD_ASSEMBLY)
        target_sources(agent_orchestration_tests PRIVATE team_plan_test.cpp)
        add_test(NAME agent_team_config COMMAND agent-team-demo --config "${CMAKE_SOURCE_DIR}/resources/team.json")
        set_tests_properties(agent_team_config PROPERTIES TIMEOUT 15 PASS_REGULAR_EXPRESSION "qa-west verify -> pass")
    endif()
    set_tests_properties(agent_team_demo agent_mixed_demo agent_market_demo PROPERTIES TIMEOUT 15)
endif()
if(WIN32)
    add_test(NAME agent_transport_winhttp_tests COMMAND agent_transport_winhttp_tests)
    set_tests_properties(agent_transport_winhttp_tests PROPERTIES TIMEOUT 30)
endif()
