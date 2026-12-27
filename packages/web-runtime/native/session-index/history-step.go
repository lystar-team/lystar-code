package main

import (
	"encoding/json"
)

// Old updates retain only their validated step ID in the offset index.
// Cache full association data only for versions actually used by a branch.
func (f *historyFile) stepState(handle *historyReader, source *historyEntry, maxLine int64) (*historyStep, error) {
	if step := f.StepStates[source.Offset]; step != nil {
		return step, nil
	}
	step, err := f.restoreStep(handle, source, maxLine)
	if err != nil {
		return nil, err
	}
	bytes := int64(len(step.Data))*3 + 128
	if f.StepBytes+bytes <= 8*1024*1024 {
		if f.StepStates == nil {
			f.StepStates = make(map[int64]*historyStep)
		}
		f.StepStates[source.Offset] = step
		f.StepBytes += bytes
		f.Bytes += bytes
	}
	return step, nil
}

// Follow strictly decreasing offsets to a full checkpoint. Only cache the requested state.
func (f *historyFile) restoreStep(handle *historyReader, source *historyEntry, maxLine int64) (*historyStep, error) {
	id := source.Step.ID
	var updates []*historyStep
	for {
		if err := handle.ctx.Err(); err != nil {
			return nil, err
		}
		if source.Length-1 > maxLine {
			return nil, historyLineError(maxLine)
		}
		raw := make([]byte, source.Length)
		if _, err := handle.ReadAt(raw, source.Offset); err != nil {
			return nil, err
		}
		var entry struct {
			Data json.RawMessage `json:"data"`
		}
		if err := json.Unmarshal(raw, &entry); err != nil {
			return nil, err
		}
		step := historyStepData(entry.Data)
		if step == nil || step.ID != id {
			return nil, changed()
		}
		var link struct {
			Previous string `json:"previousStepEntryId"`
		}
		if err := json.Unmarshal(entry.Data, &link); err != nil {
			return nil, err
		}
		if link.Previous == "" {
			if len(updates) == 0 {
				return step, nil
			}
			for i := len(updates) - 1; i >= 0; i-- {
				step.Calls = append(step.Calls, updates[i].Calls...)
				step.Entries = append(step.Entries, updates[i].Entries...)
			}
			var snapshot struct {
				Version int            `json:"version"`
				Step    map[string]any `json:"step"`
			}
			if err := json.Unmarshal(updates[0].Data, &snapshot); err != nil {
				return nil, err
			}
			snapshot.Step["toolCallIds"] = step.Calls
			snapshot.Step["messageEntryIds"] = step.Entries
			data, err := json.Marshal(snapshot)
			if err != nil {
				return nil, err
			}
			step.Data = data
			return step, nil
		}
		updates = append(updates, step)
		previous, err := f.lookup(handle, link.Previous, source.Offset, maxLine)
		if err != nil {
			return nil, err
		}
		if previous.Step == nil || previous.Step.ID != id {
			return nil, changed()
		}
		source = previous
	}
}
