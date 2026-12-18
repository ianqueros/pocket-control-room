package main

import (
	"context"
	"log"
	"slices"
	"sync"
	"time"
)

const maxConcurrentChecks = 8

const canaryMaxAge = 30 * time.Second

type networkCanary struct {
	definition checkDefinition
	mu         sync.Mutex
	startedAt  time.Time
	verdict    *canaryVerdict
}

func reconcileCanary(current *networkCanary, definitions []checkDefinition) *networkCanary {
	for _, definition := range definitions {
		if definition.Type != "canary" {
			continue
		}
		if current != nil &&
			current.definition.ID == definition.ID &&
			current.definition.Target == definition.Target &&
			current.definition.IntervalSeconds == definition.IntervalSeconds &&
			current.definition.TimeoutSeconds == definition.TimeoutSeconds &&
			slices.Equal(current.definition.AlternateTargets, definition.AlternateTargets) {
			return current
		}
		return &networkCanary{definition: definition}
	}
	return nil
}

// Scheduled and on-demand callers share the probe and its single submission.
// A scheduled caller only reuses runs newer than its current interval anchor.
func (canary *networkCanary) check(ctx context.Context, api *checksAPI, prober *prober, after time.Time) (*canaryVerdict, time.Time) {
	canary.mu.Lock()
	defer canary.mu.Unlock()

	now := time.Now()
	if ctx.Err() != nil {
		return nil, now
	}
	if canary.verdict != nil && canary.startedAt.After(after) && now.Sub(canary.verdict.RanAt) <= canaryMaxAge {
		return canary.verdict, canary.startedAt
	}
	outcome := prober.run(ctx, canary.definition, now)
	submitResult(ctx, api, canary.definition.ID, outcome)
	canary.startedAt = now
	canary.verdict = &canaryVerdict{
		CheckID: canary.definition.ID,
		Status:  outcome.Status,
		Summary: outcome.Summary,
		RanAt:   outcome.RanAt,
	}
	return canary.verdict, now
}

func runTarget(ctx context.Context, api *checksAPI, prober *prober, canary *networkCanary, definition checkDefinition, startedAt time.Time) result {
	outcome := prober.run(ctx, definition, startedAt)
	if outcome.Status == "fail" && canary != nil {
		switch definition.Type {
		case "http", "tls", "tcp", "collector":
			outcome.Canary, _ = canary.check(ctx, api, prober, time.Time{})
		}
	}
	return outcome
}

func submitResult(ctx context.Context, api *checksAPI, id string, outcome result) {
	if ctx.Err() == nil {
		if err := api.submit(ctx, id, outcome); err != nil && ctx.Err() == nil {
			log.Printf("could not submit result for %q: %v", id, err)
		}
	}
}

type scheduledCheck struct {
	definition checkDefinition
	lastStart  time.Time
	ranLocally bool
	active     bool
	running    bool
}

func (check *scheduledCheck) dueAt() time.Time {
	return check.lastStart.Add(time.Duration(check.definition.IntervalSeconds) * time.Second)
}

func reconcile(checks map[string]*scheduledCheck, definitions []checkDefinition) {
	for _, check := range checks {
		check.active = false
	}
	for _, definition := range definitions {
		check := checks[definition.ID]
		if check == nil {
			check = new(scheduledCheck)
			checks[definition.ID] = check
		}
		check.definition = definition
		check.active = true
		// Persisted completion is the restart anchor; once this process runs a
		// check, its own monotonic start remains the interval anchor.
		if !check.ranLocally && definition.LastRunAt.After(check.lastStart) {
			check.lastStart = definition.LastRunAt
		}
	}
	for id, check := range checks {
		if !check.active && !check.running {
			delete(checks, id)
		}
	}
}

type completion struct {
	id        string
	startedAt time.Time
}

// Pick the check that has waited longest past its deadline. Once it runs, its
// deadline advances, so its next run cannot jump ahead of checks still waiting.
func nextScheduledCheck(checks map[string]*scheduledCheck, now, refreshAt time.Time) (*scheduledCheck, time.Time) {
	var oldest *scheduledCheck
	var oldestDue time.Time
	next := refreshAt
	for _, check := range checks {
		if !check.active || check.running {
			continue
		}
		due := check.dueAt()
		if due.After(now) {
			if due.Before(next) {
				next = due
			}
			continue
		}
		if oldest == nil || due.Before(oldestDue) || (due.Equal(oldestDue) && check.definition.ID < oldest.definition.ID) {
			oldest, oldestDue = check, due
		}
	}
	return oldest, next
}

func runScheduledCheck(ctx context.Context, api *checksAPI, prober *prober, canary *networkCanary, definition checkDefinition, lastStart time.Time) completion {
	startedAt := time.Now()
	if definition.Type == "canary" {
		_, startedAt = canary.check(ctx, api, prober, lastStart)
	} else {
		outcome := runTarget(ctx, api, prober, canary, definition, startedAt)
		submitResult(ctx, api, definition.ID, outcome)
	}
	return completion{id: definition.ID, startedAt: startedAt}
}

func runScheduler(ctx context.Context, api *checksAPI, prober *prober, refreshInterval time.Duration) {
	checks := make(map[string]*scheduledCheck)
	completed := make(chan completion, maxConcurrentChecks)
	var runs sync.WaitGroup
	defer runs.Wait()
	timer := time.NewTimer(0)
	defer timer.Stop()
	var canary *networkCanary
	var refreshAt time.Time
	running := 0

	for ctx.Err() == nil {
		now := time.Now()
		if !now.Before(refreshAt) {
			definitions, err := api.definitions(ctx)
			if ctx.Err() != nil {
				return
			}
			if err != nil {
				log.Printf("could not load check definitions: %v", err)
			} else {
				reconcile(checks, definitions)
				canary = reconcileCanary(canary, definitions)
			}
			now = time.Now()
			refreshAt = now.Add(refreshInterval)
		}

		next := refreshAt
		for running < maxConcurrentChecks {
			check, wakeAt := nextScheduledCheck(checks, now, refreshAt)
			if check == nil {
				next = wakeAt
				break
			}

			check.running = true
			running++
			definition, lastStart, network := check.definition, check.lastStart, canary
			runs.Go(func() {
				completed <- runScheduledCheck(ctx, api, prober, network, definition, lastStart)
			})
		}
		timer.Reset(time.Until(next))
		select {
		case <-ctx.Done():
			return
		case done := <-completed:
			running--
			check := checks[done.id]
			if !check.active {
				delete(checks, done.id)
			} else {
				check.running = false
				check.ranLocally = true
				check.lastStart = done.startedAt
			}
		case <-timer.C:
		}
	}
}
