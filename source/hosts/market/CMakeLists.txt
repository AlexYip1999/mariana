add_library(agent_market STATIC src/market.cpp)
target_include_directories(agent_market PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(agent_market PUBLIC agent_orchestration)
set_target_properties(agent_market PROPERTIES FOLDER "Source/Hosts/Market")

add_executable(agent-market-demo src/main.cpp)
target_link_libraries(agent-market-demo PRIVATE agent_market)
set_target_properties(agent-market-demo PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    FOLDER "Source/Hosts/Market"
)
