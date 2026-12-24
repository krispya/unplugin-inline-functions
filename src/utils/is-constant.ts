import type { Binding } from '@babel/traverse';

/**
 * Whether nothing in its own module assigns a binding again.
 *
 * Since 7.29.16 and 8.1.4, @babel/traverse marks every named and default import as not
 * constant, because the module that exports it may assign it. `reassignedImport` answers
 * that from the exporting module, so only assignments Babel has seen count here.
 */
export function isConstant(binding: Binding): boolean {
	return binding.constant || (binding.kind === 'module' && binding.constantViolations.length === 0);
}
