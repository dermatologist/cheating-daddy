#!/bin/bash

# Test Academic Search Integration for Research Profile
# This script verifies that the research profile correctly enables academic search

echo "=========================================="
echo "Academic Search Integration Test"
echo "=========================================="
echo ""

# Colors for output
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Test counters
PASSED=0
FAILED=0

# Function to log test results
log_pass() {
    echo -e "${GREEN}✓ PASS:${NC} $1"
    ((PASSED++))
}

log_fail() {
    echo -e "${RED}✗ FAIL:${NC} $1"
    ((FAILED++))
}

log_info() {
    echo -e "${YELLOW}ℹ INFO:${NC} $1"
}

echo "Test 1: Checking if academicSearch.js exists..."
if [ -f "src/utils/academicSearch.js" ]; then
    log_pass "academicSearch.js exists"
else
    log_fail "academicSearch.js not found"
fi

echo ""
echo "Test 2: Checking if academic search is exported..."
if grep -q "module.exports" src/utils/academicSearch.js; then
    log_pass "academicSearch.js exports functions"
else
    log_fail "academicSearch.js does not export functions"
fi

echo ""
echo "Test 3: Checking if research profile has academic search instructions..."
if grep -A 15 "research:" src/utils/prompts.js | grep -q "ACADEMIC SEARCH TOOL USAGE"; then
    log_pass "Research profile includes academic search instructions"
else
    log_fail "Research profile missing academic search instructions"
fi

echo ""
echo "Test 4: Checking if getEnabledTools enables academic search for research profile..."
if grep -A 5 "shouldEnableAcademicSearch" src/utils/gemini.js | grep -q "selectedProfile === 'research'"; then
    log_pass "Academic search enabled for research profile"
else
    log_fail "Academic search not properly enabled for research profile"
fi

echo ""
echo "Test 5: Checking if tools are passed to Gemini API..."
if grep "tools: enabledTools" src/utils/gemini.js > /dev/null; then
    log_pass "Tools passed to Gemini API config"
else
    log_fail "Tools not passed to Gemini API config"
fi

echo ""
echo "Test 6: Checking if profile is passed to getEnabledTools..."
if grep "getEnabledTools(profile)" src/utils/gemini.js > /dev/null; then
    log_pass "Profile passed to getEnabledTools()"
else
    log_fail "Profile not passed to getEnabledTools()"
fi

echo ""
echo "Test 7: Checking speaker labels for research profile..."
if grep -A 10 "buildContextMessage" src/utils/gemini.js | grep -q "research:.*Colleague"; then
    log_pass "Research profile has correct speaker labels"
else
    log_fail "Research profile missing correct speaker labels"
fi

echo ""
echo "Test 8: Checking if profile change reinitializes session..."
if grep -A 10 "handleProfileChange" src/components/app/CheatingDaddyApp.js | grep -q "handleStop\|handleStart"; then
    log_pass "Profile change triggers session reinitialization"
else
    log_fail "Profile change does not reinitialize session"
fi

echo ""
echo "=========================================="
echo "Test Summary"
echo "=========================================="
echo -e "${GREEN}Passed: $PASSED${NC}"
echo -e "${RED}Failed: $FAILED${NC}"
echo ""

if [ $FAILED -eq 0 ]; then
    echo -e "${GREEN}All tests passed! Academic search integration is correct.${NC}"
    echo ""
    echo "To manually test:"
    echo "1. Run: npm start"
    echo "2. Go to AI Customize settings"
    echo "3. Select 'Research Meeting' profile"
    echo "4. Start a session"
    echo "5. Check console for: 'Added Academic Search tool (research profile)'"
    echo "6. Ask a research question to trigger academic search"
    exit 0
else
    echo -e "${RED}Some tests failed. Please review the integration.${NC}"
    exit 1
fi
