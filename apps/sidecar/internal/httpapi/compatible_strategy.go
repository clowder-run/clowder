package httpapi

import (
	"slices"

	"github.com/Masterminds/semver"
	"github.com/psviderski/uncloud/pkg/api"
	"github.com/psviderski/uncloud/pkg/client/deploy"
	"github.com/psviderski/uncloud/pkg/client/deploy/scheduler"
	deployop "github.com/psviderski/uncloud/pkg/client/operation"
)

// Daemons before this can't update containers in place and drop labels from the specs they store.
var inPlaceUpdateVersion = semver.MustParse("0.22.0")

// compatibleStrategy is Uncloud's rolling strategy, but while any machine runs an older daemon it
// ignores labels and recreates what it would update in place, as Uncloud 0.21 did.
// shortcut: recreates every container of the service, delete once clusters older than 0.22 aren't supported.
type compatibleStrategy struct {
	deploy.RollingStrategy
}

func (s *compatibleStrategy) Plan(
	state *scheduler.ClusterState, svc *api.Service, spec api.ServiceSpec,
) (deploy.ServicePlan, error) {
	if state == nil || !slices.ContainsFunc(state.Machines, hasOldDaemon) {
		return s.RollingStrategy.Plan(state, svc, spec)
	}

	// The stored spec would never match these, so every deployment would recreate the containers.
	spec.Labels, spec.Container.Labels = nil, nil

	plan, err := s.RollingStrategy.Plan(state, svc, spec)
	if err != nil || !slices.ContainsFunc(plan.Operations, isInPlaceUpdate) {
		return plan, err
	}

	recreate := s.RollingStrategy
	recreate.ForceRecreate = true
	return recreate.Plan(state, svc, spec)
}

// hasOldDaemon also counts unknown versions, because recreating works on every daemon.
func hasOldDaemon(machine *scheduler.Machine) bool {
	version, err := semver.NewVersion(machine.Info.DaemonVersion)
	return err != nil || version.LessThan(inPlaceUpdateVersion)
}

func isInPlaceUpdate(op deployop.Operation) bool {
	_, ok := op.(*deployop.UpdateContainerOperation)
	return ok
}
