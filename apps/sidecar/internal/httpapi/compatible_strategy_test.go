package httpapi

import (
	"testing"

	"github.com/docker/docker/api/types/container"
	"github.com/psviderski/uncloud/api/pb"
	"github.com/psviderski/uncloud/pkg/api"
	"github.com/psviderski/uncloud/pkg/client/deploy/scheduler"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestCompatibleStrategy(t *testing.T) {
	spec := api.ServiceSpec{
		Name: "web", Mode: api.ServiceModeReplicated, Replicas: 1,
		Container: api.ContainerSpec{Image: "nginx", Resources: api.ContainerResources{Memory: 1 << 28}},
	}
	moreMemory := spec.Clone()
	moreMemory.Container.Resources.Memory = 1 << 29
	labelled := spec.Clone()
	labelled.Labels = map[string]string{"owner": "alice"}
	labelled.Container.Labels = map[string]string{"backup": "true"}

	for _, test := range []struct {
		name, daemon string
		spec         api.ServiceSpec
		actions      []string
	}{
		{"updates memory in place", "0.22.0", moreMemory, []string{"update"}},
		{"updates memory in place on a nightly", "0.23.0-nightly-e8f2e37", moreMemory, []string{"update"}},
		{"recreates on an old daemon", "0.21.0", moreMemory, []string{"replace"}},
		{"recreates on an unknown daemon", "", moreMemory, []string{"replace"}},
		{"applies labels", "0.22.0", labelled, []string{"replace"}},
		{"ignores labels on an old daemon", "0.21.0", labelled, []string{}},
	} {
		t.Run(test.name, func(t *testing.T) {
			state := &scheduler.ClusterState{Machines: []*scheduler.Machine{
				{Info: &pb.MachineInfo{Id: "m1", Name: "one", DaemonVersion: test.daemon}},
			}}
			svc := &api.Service{
				ID: "svc-web", Name: "web", Mode: spec.Mode,
				Containers: []api.MachineServiceContainer{{MachineID: "m1", Container: api.ServiceContainer{
					Container: api.Container{InspectResponse: container.InspectResponse{
						ContainerJSONBase: &container.ContainerJSONBase{
							ID:    "0123456789abcdef",
							State: &container.State{Running: true},
							HostConfig: &container.HostConfig{
								Resources: container.Resources{Memory: spec.Container.Resources.Memory},
							},
						},
						Config: &container.Config{},
					}},
					ServiceSpec: spec,
				}}},
			}

			plan, err := (&compatibleStrategy{}).Plan(state, svc, test.spec)
			require.NoError(t, err)

			actions := []string{}
			for _, op := range planOperationsFromOperations(plan.Operations) {
				actions = append(actions, op.Action)
			}
			assert.Equal(t, test.actions, actions)
		})
	}
}
