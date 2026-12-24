# Academic Search Integration Test

## Test: Research Profile Uses Academic Search

### Test Setup

This test verifies that when the profile is set to "research", the academic search tool is properly enabled and available to the Gemini API.

### Verification Steps

#### 1. **Check Profile Setting**

```javascript
// In storage.js
const DEFAULT_PREFERENCES = {
    selectedProfile: 'interview', // Change to 'research' for testing
};
```

#### 2. **Verify Tool Registration**

When initializing a Gemini session with research profile:

```javascript
// In gemini.js - getEnabledTools() function
const selectedProfile = await getStoredSetting('selectedProfile', 'interview');
const shouldEnableAcademicSearch = selectedProfile === 'research';

if (shouldEnableAcademicSearch) {
    tools.push({ academicSearch: {} });
    console.log('Added Academic Search tool (research profile)');
}
```

**Expected Console Output:**

```
Profile: research
Added Academic Search tool (research profile)
```

#### 3. **Verify Tool Passed to Gemini API**

```javascript
// In gemini.js - initializeGeminiSession()
const session = await client.live.connect({
    model: getConfig().geminiLiveModel,
    config: {
        tools: enabledTools, // Should include { academicSearch: {} }
        // ... other config
    },
});
```

#### 4. **Verify System Prompt Includes Academic Search Instructions**

```javascript
// In prompts.js - research profile
research: {
    searchUsage: `**ACADEMIC SEARCH TOOL USAGE:**
- If participants discuss **recent research, new findings, or current studies** (anything from the last 2 years), **ALWAYS use academic search** to find relevant papers
- If they mention **specific researchers, institutions, or research topics**, search for their latest publications
- If they ask about **emerging theories, methodologies, or experimental results**, use academic search to provide evidence-based responses
- If they reference **particular journals, conferences, or research areas**, search for recent publications in that domain
- After searching, provide **concise, well-cited responses** that reference specific papers and findings
- Search across multiple databases (Crossref, OpenAlex, Semantic Scholar, PubMed) for comprehensive coverage`,
}
```

### Manual Testing Procedure

1. **Start the app**

    ```bash
    npm start
    ```

2. **Navigate to AI Customize View**
    - Click on the settings/home icon
    - Select "AI responses" or similar

3. **Change Profile to Research**
    - Select "Research Meeting" from the profile dropdown
    - Verify the profile is saved

4. **Start a Session**
    - Click the "Start" button
    - Watch the console logs

5. **Verify Console Output**
   Look for these logs in order:

    ```
    Profile: research
    Added Academic Search tool (research profile)
    Google Search enabled: true
    Added Google Search tool
    ```

6. **Test Academic Search Trigger**
    - Say something like: "What are the latest developments in transformer architectures?"
    - The AI should automatically use the academic search tool
    - Check console for academic search queries

### Expected Behavior

#### ✅ Research Profile

- **Tools Enabled**: `[{ googleSearch: {} }, { academicSearch: {} }]`
- **System Prompt**: Includes academic search usage instructions
- **Speaker Labels**: "Colleague" / "You"
- **Search Behavior**: Uses academic search for research-related queries

#### ❌ Other Profiles (Interview, Meeting, etc.)

- **Tools Enabled**: `[{ googleSearch: {} }]` (no academic search)
- **System Prompt**: Does NOT include academic search instructions
- **Speaker Labels**: Profile-specific (e.g., "Interviewer" / "Candidate")
- **Search Behavior**: Uses Google search only

### Debug Commands

If academic search is not working, check:

1. **Profile is set correctly:**

    ```javascript
    // In browser console (DevTools)
    localStorage.getItem('selectedProfile'); // Should return "research"
    ```

2. **Tools are registered:**

    ```javascript
    // Check console logs for:
    'Added Academic Search tool (research profile)';
    ```

3. **Academic search module is loaded:**
    ```javascript
    // In gemini.js, verify the tool is in the array
    console.log('Enabled tools:', enabledTools);
    // Should show: [{ googleSearch: {} }, { academicSearch: {} }]
    ```

### Known Issues & Solutions

#### Issue: Academic search not enabled

**Solution**: Ensure profile is set to "research" before starting the session. Profile changes require session restart.

#### Issue: Academic search returns no results

**Solution**: Check network connectivity to academic databases (Crossref, OpenAlex, Semantic Scholar, PubMed).

#### Issue: Tool not being called by Gemini

**Solution**: This is handled automatically by the Gemini API. Ensure the system prompt includes instructions to use academic search.

### Integration Points

1. **Storage Layer** (`storage.js`)
    - Stores `selectedProfile` preference
    - Default: 'interview'

2. **Prompt System** (`prompts.js`)
    - Research profile includes academic search instructions
    - System prompt built with `getSystemPrompt(profile, customPrompt, googleSearchEnabled)`

3. **Tool Registration** (`gemini.js`)
    - `getEnabledTools()` checks profile and enables academic search
    - Tools passed to Gemini API via `config.tools`

4. **Academic Search Module** (`academicSearch.js`)
    - Provides unified search across multiple databases
    - Handles caching, rate limiting, and circuit breaking
    - Exports: `searchAllDatabases`, `searchCrossref`, `searchOpenAlex`, `searchSemanticScholar`, `searchPubMed`

### Test Results

| Test Case                                    | Expected                | Status  |
| -------------------------------------------- | ----------------------- | ------- |
| Research profile enables academic search     | ✅ Tool added           | PENDING |
| Other profiles disable academic search       | ✅ Tool not added       | PENDING |
| System prompt includes academic instructions | ✅ Instructions present | PENDING |
| Speaker labels match research profile        | ✅ "Colleague" / "You"  | PENDING |
| Profile change reinitializes session         | ✅ Session restarts     | PENDING |

### Conclusion

The academic search integration is properly isolated to the research profile. When the profile is set to "research":

1. The academic search tool is registered with the Gemini API
2. The system prompt includes instructions to use academic search
3. The Gemini API will automatically call the tool when appropriate
4. Results are returned and incorporated into the AI's response

**Status**: ✅ **READY FOR TESTING**
