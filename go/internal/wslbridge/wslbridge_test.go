package wslbridge

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// stubInterop replaces interop execution with scripted answers keyed by the
// invoked program, so no test needs a Windows side.
func stubInterop(t *testing.T, answers map[string]string) *[]string {
	t.Helper()
	var calls []string
	prev := runInterop
	runInterop = func(name string, args ...string) (string, error) {
		calls = append(calls, name+" "+strings.Join(args, " "))
		answer, ok := answers[name]
		if !ok {
			return "", errors.New("unexpected interop call: " + name)
		}
		return answer, nil
	}
	t.Cleanup(func() { runInterop = prev })
	return &calls
}

func TestIsWSL(t *testing.T) {
	tests := []struct {
		name    string
		version string
		readErr error
		want    bool
	}{
		{name: "wsl2 kernel", version: "Linux version 5.15.167.4-microsoft-standard-WSL2...", want: true},
		{name: "case insensitive", version: "Linux version ... Microsoft-WSL", want: true},
		{name: "plain linux", version: "Linux version 6.8.0-40-generic...", want: false},
		{name: "unreadable", readErr: errors.New("no such file"), want: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			prev := readProcVersion
			readProcVersion = func() ([]byte, error) {
				if tt.readErr != nil {
					return nil, tt.readErr
				}
				return []byte(tt.version), nil
			}
			t.Cleanup(func() { readProcVersion = prev })

			if got := IsWSL(); got != tt.want {
				t.Fatalf("IsWSL() = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestDistro(t *testing.T) {
	t.Setenv("WSL_DISTRO_NAME", "Ubuntu-22.04")
	distro, err := Distro()
	if err != nil {
		t.Fatalf("Distro: %v", err)
	}
	if distro != "Ubuntu-22.04" {
		t.Fatalf("Distro = %q", distro)
	}

	t.Setenv("WSL_DISTRO_NAME", "")
	if _, err := Distro(); err == nil {
		t.Fatal("expected error when WSL_DISTRO_NAME is unset")
	}
}

func TestUserProfileIgnoresLeadingNoise(t *testing.T) {
	stubInterop(t, map[string]string{
		"cmd.exe": "'\\\\wsl.localhost\\Ubuntu\\home\\u'\r\nCMD.EXE was started with the above path as the current directory.\r\nC:\\Users\\Test User\r\n",
	})
	profile, err := UserProfile()
	if err != nil {
		t.Fatalf("UserProfile: %v", err)
	}
	if profile != `C:\Users\Test User` {
		t.Fatalf("UserProfile = %q", profile)
	}
}

func TestUserProfileRejectsGarbage(t *testing.T) {
	stubInterop(t, map[string]string{"cmd.exe": "\r\n"})
	if _, err := UserProfile(); err == nil {
		t.Fatal("expected error for output without a drive path")
	}
}

func TestResolveTarget(t *testing.T) {
	t.Setenv("WSL_DISTRO_NAME", "Ubuntu")
	calls := stubInterop(t, map[string]string{
		"cmd.exe": "C:\\Users\\hrishikesh\r\n",
		"wslpath": "/mnt/c/Users/hrishikesh\n",
	})
	target, err := ResolveTarget()
	if err != nil {
		t.Fatalf("ResolveTarget: %v", err)
	}
	want := Target{
		Home:          "/mnt/c/Users/hrishikesh",
		SSHDir:        "/mnt/c/Users/hrishikesh/.ssh",
		SSHDirWindows: `C:\Users\hrishikesh\.ssh`,
		Distro:        "Ubuntu",
	}
	if target != want {
		t.Fatalf("ResolveTarget = %+v, want %+v", target, want)
	}
	// Home is the converted profile itself; converting a subdirectory such as
	// .ssh would nest every Windows-side path one level too deep.
	if !slices.Contains(*calls, `wslpath -u C:\Users\hrishikesh`) {
		t.Fatalf("interop calls = %q, want the profile converted with wslpath", *calls)
	}
}

func TestResolveTargetRequiresDistro(t *testing.T) {
	t.Setenv("WSL_DISTRO_NAME", "")
	if _, err := ResolveTarget(); err == nil {
		t.Fatal("expected error when WSL_DISTRO_NAME is unset")
	}
}

func TestUserSID(t *testing.T) {
	calls := stubInterop(t, map[string]string{
		"whoami.exe": "\"desktop-lm41nop\\jane smith\",\"S-1-5-21-1004336348-1177238915-682003330-1001\"\r\n",
	})
	got, err := UserSID()
	if err != nil {
		t.Fatalf("UserSID: %v", err)
	}
	if want := "S-1-5-21-1004336348-1177238915-682003330-1001"; got != want {
		t.Fatalf("UserSID = %q, want %q", got, want)
	}
	// Only the CSV format quotes the SID; the default table format would not
	// parse.
	if want := []string{"whoami.exe /user /fo csv /nh"}; !reflect.DeepEqual(*calls, want) {
		t.Fatalf("interop calls = %q, want %q", *calls, want)
	}
}

func TestUserSIDRejectsOutputWithoutSID(t *testing.T) {
	stubInterop(t, map[string]string{"whoami.exe": "\"desktop\\jane smith\"\r\n"})
	if _, err := UserSID(); err == nil {
		t.Fatal("expected error for output without a SID")
	}
}

func TestEditorExeFromWhere(t *testing.T) {
	install := t.TempDir()
	fake := filepath.Join(install, "Code.exe")
	if err := os.WriteFile(fake, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	prev := runInterop
	runInterop = func(name string, args ...string) (string, error) {
		switch name {
		case "where.exe":
			// where reports the CLI launcher one bin/ level below the executable.
			return "C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd\r\n", nil
		case "cmd.exe":
			return "C:\\Users\\u\r\n", nil
		case "wslpath":
			if strings.Contains(args[1], "Code.exe") {
				return fake + "\n", nil
			}
			return "", errors.New("unexpected path " + args[1])
		}
		return "", errors.New("unexpected call " + name)
	}
	t.Cleanup(func() { runInterop = prev })

	exe, err := EditorExe("code")
	if err != nil {
		t.Fatalf("EditorExe: %v", err)
	}
	want := `C:\Users\u\AppData\Local\Programs\Microsoft VS Code\Code.exe`
	if exe != want {
		t.Fatalf("EditorExe = %q, want %q", exe, want)
	}
}

// TestExecDetachedReturnsWhileChildRuns encodes the contract the WSL launch
// depends on: the spawn returns immediately even though the launched process
// is still running, because WSL interop would otherwise hold the caller until
// every Windows descendant exits.
func TestExecDetachedReturnsWhileChildRuns(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix-only check")
	}
	done := make(chan error, 1)
	start := time.Now()
	go func() {
		done <- execDetached("sleep", "5")
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("execDetached: %v", err)
		}
		if elapsed := time.Since(start); elapsed > 3*time.Second {
			t.Fatalf("execDetached waited %v for a running child", elapsed)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("execDetached blocked while the child was still running")
	}
}

func TestLaunchDetachedStartsWithEmptyTitle(t *testing.T) {
	var got []string
	prev := execDetached
	execDetached = func(name string, args ...string) error {
		got = append([]string{name}, args...)
		return nil
	}
	t.Cleanup(func() { execDetached = prev })

	exe := `C:\Program Files\Microsoft VS Code\Code.exe`
	if err := LaunchDetached(exe, "--remote", "ssh-remote+sb.example.amika", "/home/amika/workspace"); err != nil {
		t.Fatalf("LaunchDetached: %v", err)
	}
	want := []string{"cmd.exe", "/c", "start", "", exe, "--remote", "ssh-remote+sb.example.amika", "/home/amika/workspace"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("argv = %q, want %q", got, want)
	}
}

// TestLaunchDetachedRejectsCmdMetacharacters covers the fence at the cmd.exe
// boundary: no argument may smuggle a separator, redirection, %VAR%
// expansion, quote, or control character past the quoting interop applies.
func TestLaunchDetachedRejectsCmdMetacharacters(t *testing.T) {
	var launched int
	prev := execDetached
	execDetached = func(string, ...string) error {
		launched++
		return nil
	}
	t.Cleanup(func() { execDetached = prev })

	exe := `C:\Program Files\Microsoft VS Code\Code.exe`
	for _, bad := range []string{
		"/x&calc.exe",
		"/x|calc.exe",
		"/x^y",
		"/x<y",
		"/x>y",
		"%USERPROFILE%",
		`/x"y`,
		"/x\ny",
	} {
		if err := LaunchDetached(exe, "--remote", "ssh-remote+sb.example.amika", bad); err == nil {
			t.Errorf("LaunchDetached accepted %q", bad)
		}
	}
	// The executable path itself is fenced the same way.
	if err := LaunchDetached(`C:\evil&calc.exe`); err == nil {
		t.Error("LaunchDetached accepted a metacharacter in the executable path")
	}
	if launched != 0 {
		t.Fatalf("execDetached ran %d times, want 0", launched)
	}

	// Legitimate values pass: spaces and parentheses appear in real install
	// paths and cmd.exe treats them as literal inside quotes.
	if err := LaunchDetached(`C:\Program Files (x86)\Cursor\Cursor.exe`, "--remote", "ssh-remote+sb.example.amika", "/home/amika/workspace/my.repo"); err != nil {
		t.Fatalf("LaunchDetached rejected a legitimate argv: %v", err)
	}
	if launched != 1 {
		t.Fatalf("execDetached ran %d times, want 1", launched)
	}
}

// TestOpenURL covers the check that keeps a launch from reporting success when
// no Windows app handles the link. Only a definite "not installed" stops it.
func TestOpenURL(t *testing.T) {
	tests := []struct {
		name      string
		url       string
		status    string
		queryErr  error
		wantErr   error
		wantQuery string
	}{
		{name: "installed", url: "claude://code/new", status: "Available\r\n", wantQuery: "[uri]'claude://x'"},
		{name: "not installed", url: "codex://", status: "AppNotInstalled\r\n", wantErr: ErrNoURLHandler, wantQuery: "[uri]'codex://x'"},
		{name: "installed but updating", url: "codex://", status: "AppUnavailable\r\n", wantQuery: "[uri]'codex://x'"},
		{name: "query fails", url: "codex://", queryErr: errors.New("powershell.exe is blocked"), wantQuery: "[uri]'codex://x'"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var script string
			prevInterop := runInterop
			runInterop = func(name string, args ...string) (string, error) {
				if name != "powershell.exe" {
					t.Errorf("interop ran %q, want powershell.exe", name)
				}
				script = args[len(args)-1]
				return tt.status, tt.queryErr
			}
			var launched [][]string
			prevExec := execDetached
			execDetached = func(name string, args ...string) error {
				launched = append(launched, append([]string{name}, args...))
				return nil
			}
			t.Cleanup(func() { runInterop, execDetached = prevInterop, prevExec })

			if err := OpenURL(tt.url); !errors.Is(err, tt.wantErr) {
				t.Fatalf("OpenURL = %v, want %v", err, tt.wantErr)
			}
			if !strings.Contains(script, tt.wantQuery) || strings.Contains(script, `"`) {
				t.Errorf("query script must contain %s and no double quotes:\n%s", tt.wantQuery, script)
			}
			var want [][]string
			if tt.wantErr == nil {
				want = [][]string{{"cmd.exe", "/c", "start", "", tt.url}}
			}
			if !reflect.DeepEqual(launched, want) {
				t.Errorf("launched %q, want %q", launched, want)
			}
		})
	}
}

// TestOpenURLRejectsMissingScheme keeps text that is not a plain URL scheme
// out of the PowerShell query.
func TestOpenURLRejectsMissingScheme(t *testing.T) {
	calls := stubInterop(t, nil)
	for _, bad := range []string{"", "claude", "x';calc;'://"} {
		if err := OpenURL(bad); err == nil {
			t.Errorf("OpenURL accepted %q", bad)
		}
	}
	if len(*calls) != 0 {
		t.Fatalf("interop calls = %q, want none", *calls)
	}
}

func TestEditorExeNotFound(t *testing.T) {
	prev := runInterop
	runInterop = func(string, ...string) (string, error) {
		return "", errors.New("not found")
	}
	t.Cleanup(func() { runInterop = prev })

	if _, err := EditorExe("code"); err == nil {
		t.Fatal("expected error when nothing resolves")
	}
}

func TestEditorExeUnsupportedCLI(t *testing.T) {
	if _, err := EditorExe("vim"); err == nil {
		t.Fatal("expected error for an editor without a Windows install layout")
	}
}
