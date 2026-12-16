package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"time"
)

const herdrProtocol = 22
const herdrRequestID = "pocket-agents"

type herdrClient struct {
	path string
}

type herdrAgent struct {
	PaneID        string      `json:"pane_id"`
	Agent         string      `json:"agent"`
	WorkspaceID   string      `json:"workspace_id"`
	TabID         string      `json:"tab_id"`
	Name          string      `json:"name"`
	Title         string      `json:"title"`
	TerminalTitle string      `json:"terminal_title_stripped"`
	Status        string      `json:"agent_status"`
	CWD           string      `json:"cwd"`
	ForegroundCWD string      `json:"foreground_cwd"`
	Session       *sessionRef `json:"agent_session"`
}

type sessionRef struct {
	Agent string `json:"agent"`
	Kind  string `json:"kind"`
	Value string `json:"value"`
}

type herdrPane struct {
	ID          string `json:"pane_id"`
	TerminalID  string `json:"terminal_id"`
	WorkspaceID string `json:"workspace_id"`
	TabID       string `json:"tab_id"`
	Label       string `json:"label"`
}

type herdrSnapshot struct {
	Protocol   int          `json:"protocol"`
	Agents     []herdrAgent `json:"agents"`
	Workspaces []struct {
		ID    string `json:"workspace_id"`
		Label string `json:"label"`
	} `json:"workspaces"`
	Tabs []struct {
		ID    string `json:"tab_id"`
		Label string `json:"label"`
	} `json:"tabs"`
	Panes []herdrPane `json:"panes"`
}

type herdrProcessInfo struct {
	PaneID          string `json:"pane_id"`
	ForegroundGroup uint32 `json:"foreground_process_group_id"`
	Processes       []struct {
		PID  uint32 `json:"pid"`
		Name string `json:"name"`
	} `json:"foreground_processes"`
}

type herdrReply struct {
	Type        string            `json:"type"`
	Protocol    int               `json:"protocol"`
	Snapshot    *herdrSnapshot    `json:"snapshot"`
	ProcessInfo *herdrProcessInfo `json:"process_info"`
	Read        *struct {
		PaneID string `json:"pane_id"`
		Text   string `json:"text"`
	} `json:"read"`
}

func (c herdrClient) check(ctx context.Context) error {
	reply, err := c.call(ctx, "ping", struct{}{}, "pong")
	if err != nil {
		return err
	}
	return checkProtocol(reply.Protocol)
}

func checkProtocol(protocol int) error {
	if protocol != herdrProtocol {
		return fmt.Errorf("herdr protocol %d, want %d", protocol, herdrProtocol)
	}
	return nil
}

func (c herdrClient) snapshot(ctx context.Context) (*herdrSnapshot, error) {
	reply, err := c.call(ctx, "session.snapshot", struct{}{}, "session_snapshot")
	if err != nil {
		return nil, err
	}
	if reply.Snapshot == nil {
		return nil, errors.New("missing herdr snapshot")
	}
	if err := checkProtocol(reply.Snapshot.Protocol); err != nil {
		return nil, err
	}
	return reply.Snapshot, nil
}

func (c herdrClient) visibleTail(ctx context.Context, paneID string) (string, error) {
	params := struct {
		PaneID string `json:"pane_id"`
		Source string `json:"source"`
		Format string `json:"format"`
	}{paneID, "visible", "text"}
	reply, err := c.call(ctx, "pane.read", params, "pane_read")
	if err != nil {
		return "", err
	}
	if reply.Read == nil || reply.Read.PaneID != paneID {
		return "", errors.New("unexpected herdr pane")
	}
	return reply.Read.Text, nil
}

func (c herdrClient) processInfo(ctx context.Context, paneID string) (*herdrProcessInfo, error) {
	params := struct {
		PaneID string `json:"pane_id"`
	}{paneID}
	reply, err := c.call(ctx, "pane.process_info", params, "pane_process_info")
	if err != nil {
		return nil, err
	}
	if reply.ProcessInfo == nil || reply.ProcessInfo.PaneID != paneID {
		return nil, errors.New("unexpected herdr pane")
	}
	return reply.ProcessInfo, nil
}

var errAgentBlocked = errors.New("herdr agent blocked")
var errPaneNotFound = errors.New("herdr pane not found")

func (c herdrClient) prompt(ctx context.Context, paneID, text string) error {
	params := struct {
		Target string `json:"target"`
		Text   string `json:"text"`
	}{paneID, text}
	_, err := c.call(ctx, "agent.prompt", params, "agent_prompted")
	return err
}

func (c herdrClient) sendPassword(ctx context.Context, paneID string, secret json.RawMessage) error {
	target, err := json.Marshal(paneID)
	if err != nil {
		return err
	}
	// Forward the validated JSON string without making a second encoded copy of the secret.
	_, err = c.exchange(ctx, "pane.send_input", "ok", func(conn net.Conn) error {
		request := net.Buffers{
			[]byte(`{"id":"` + herdrRequestID + `","method":"pane.send_input","params":{"pane_id":`),
			target, []byte(`,"text":`), secret, []byte(",\"keys\":[\"enter\"]}}\n"),
		}
		_, err := request.WriteTo(conn)
		return err
	})
	return err
}

// Each connection carries one request, so the request ID only needs to be unique on that connection.
func (c herdrClient) call(ctx context.Context, method string, params any, wantType string) (herdrReply, error) {
	request := struct {
		ID     string `json:"id"`
		Method string `json:"method"`
		Params any    `json:"params"`
	}{herdrRequestID, method, params}
	return c.exchange(ctx, method, wantType, func(conn net.Conn) error {
		return json.NewEncoder(conn).Encode(request)
	})
}

func (c herdrClient) exchange(ctx context.Context, method, wantType string, writeRequest func(net.Conn) error) (herdrReply, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", c.path)
	if err != nil {
		return herdrReply{}, err
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return herdrReply{}, err
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()

	if err := writeRequest(conn); err != nil {
		return herdrReply{}, err
	}
	var response struct {
		ID     string     `json:"id"`
		Result herdrReply `json:"result"`
		Error  *struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.NewDecoder(io.LimitReader(conn, 16<<20)).Decode(&response); err != nil {
		return herdrReply{}, err
	}
	if response.ID == herdrRequestID && response.Result.Type == "" && response.Error != nil {
		switch response.Error.Code {
		case "agent_blocked":
			return herdrReply{}, errAgentBlocked
		case "pane_not_found":
			return herdrReply{}, errPaneNotFound
		}
	}
	if response.ID != herdrRequestID || response.Error != nil || response.Result.Type != wantType {
		return herdrReply{}, fmt.Errorf("unexpected herdr %s response", method)
	}
	return response.Result, nil
}
