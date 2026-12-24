add_library(agent_acp_host STATIC src/deployment.cpp)
target_include_directories(agent_acp_host PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(agent_acp_host PUBLIC agent_connectors PRIVATE agent_third_party)
set_target_properties(agent_acp_host PROPERTIES FOLDER "Source/Hosts/ACP")

add_executable(agent-acp src/main.cpp)
target_link_libraries(agent-acp PRIVATE agent_acp_host agent_review_team agent_third_party)
set_target_properties(agent-acp PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    FOLDER "Source/Hosts/ACP"
)

# 两个命令行宿主共用输出目录。生成构建系统时写入，单独构建 agent-cli 也能使用。
foreach(script bridge.mjs engines.mjs native-codex.mjs native-claude.mjs native-dsh.mjs)
    file(GENERATE OUTPUT "$<TARGET_FILE_DIR:agent-acp>/acp/${script}"
        INPUT "${CMAKE_SOURCE_DIR}/source/integrations/connectors/bridge/${script}")
endforeach()
