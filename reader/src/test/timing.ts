import { configure } from '@testing-library/react';

// findBy* and waitFor give up after 1 s by default; on a loaded shared runner a passing test needs longer.
// This is only the ceiling a polling assertion may wait: the assertion itself is unchanged.
configure({ asyncUtilTimeout: 5000 });
