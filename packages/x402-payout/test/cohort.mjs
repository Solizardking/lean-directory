// The beta cohort the fixtures' solvers belong to (preflight and the agent check it during the beta), as GitHub answers it.
export const COHORT = [1, 11, 99, 4242, 5151];
export const cohortGitHub = (p) => (p.startsWith('repos/kaylum54/lean-beta-cohort/collaborators') ? COHORT.map((id) => ({ id })) : []);
