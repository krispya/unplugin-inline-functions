import _traverse, { Binding, NodePath, Scope } from '@babel/traverse';
import * as t from '@babel/types';
import {
	bindingKey,
	exportedBindingName,
	InlinableFunction,
	reassignedImport,
	resolveBinding,
	resolveSource,
	sameExternalSource,
} from '../collect-metadata';
import { getBabelDefaultExport } from './babel-exports';
import { createRelativePath } from './create-relative-path';
import { getFunctionBody } from './get-function-body';
import { isConstant } from './is-constant';

const traverse = getBabelDefaultExport(_traverse);

export function undefinedValue() {
	return t.unaryExpression('void', t.numericLiteral(0));
}

function containsScope(scope: Scope, parent: Scope): boolean {
	for (let current: Scope | undefined = scope; current; current = current.parent) {
		if (current === parent) return true;
	}
	return false;
}

function sameBinding(left: Binding | undefined, right: Binding): boolean {
	return Boolean(left && bindingKey(left.identifier) === bindingKey(right.identifier));
}

function runtimeIdentifier(path: NodePath<t.Identifier>): boolean {
	const referenced = path.isReferencedIdentifier();
	const binding = path.isBindingIdentifier();
	return referenced || binding;
}

/** Plan imports before editing the caller. Inaccessible closures keep their original call. */
function dependencyPlan(call: NodePath<t.CallExpression>, fn: InlinableFunction) {
	const free = new Map<string, Binding | undefined>();
	let safe = !fn.func.async && !fn.func.generator && fn.func.params.every(t.isIdentifier);
	if (
		t.isFunctionExpression(fn.func) &&
		fn.func.id &&
		fn.path.scope.getBinding(fn.func.id.name)?.referenced
	)
		safe = false;
	const params = new Set(fn.func.params.filter(t.isIdentifier).map((param) => param.name));
	fn.path.traverse({
		ThisExpression() {
			safe = false;
		},
		Super() {
			safe = false;
		},
		MetaProperty() {
			safe = false;
		},
		Class() {
			safe = false;
		},
		'TSEnumDeclaration|TSModuleDeclaration|TSImportEqualsDeclaration'() {
			safe = false;
		},
		CatchClause(path) {
			// A var declaration sharing a catch parameter's name has special assignment
			// semantics that cannot be lowered to an ordinary block binding.
			if (
				t.isIdentifier(path.node.param) &&
				fn.path.scope.getBinding(path.node.param.name)?.kind === 'var'
			)
				safe = false;
		},
		VariableDeclarator(path) {
			if (
				!t.isIdentifier(path.node.id) ||
				(!t.isFunctionExpression(path.node.init) &&
					!t.isArrowFunctionExpression(path.node.init))
			)
				return;
			const binding = path.scope.getBinding(path.node.id.name);
			if (
				binding?.referencePaths.some(
					(reference) =>
						!reference.parentPath?.isCallExpression() || reference.key !== 'callee'
				)
			)
				safe = false;
		},
		CallExpression(path) {
			if (t.isIdentifier(path.node.callee, { name: 'eval' })) safe = false;
		},
		Identifier(path) {
			if (path.parentPath === fn.path && path.key === 'id') return;
			if (
				path.findParent(
					(parent) =>
						parent.isTSType() ||
						parent.isTSTypeAnnotation() ||
						parent.isTSTypeAliasDeclaration() ||
						parent.isTSInterfaceDeclaration()
				)
			)
				return;
			if (!runtimeIdentifier(path)) return;
			if (path.node.name === 'arguments') {
				safe = false;
				return;
			}
			const binding = path.scope.getBinding(path.node.name);
			if (binding && containsScope(binding.scope, fn.path.scope)) return;
			if (binding && resolveBinding(binding)?.key === fn.key) safe = false;
			free.set(path.node.name, binding);
		},
		FunctionDeclaration(path) {
			if (
				path.parentPath === fn.path.get('body') &&
				path.node.id &&
				params.has(path.node.id.name)
			)
				safe = false;
			const binding = path.node.id && path.parentPath.scope.getBinding(path.node.id.name);
			if (
				binding &&
				binding.referencePaths.some(
					(reference) =>
						!reference.parentPath?.isCallExpression() || reference.key !== 'callee'
				)
			)
				safe = false;
		},
	});
	if (!safe) return;

	const callerFile = call.scope.getProgramParent().path.node.loc?.filename;
	const names = new Map<string, string>();
	const imports: t.ImportDeclaration[] = [];
	const changing: string[] = [];
	for (const [name, binding] of free) {
		const callerBinding = call.scope.getBinding(name);
		if (!binding) {
			// A free global must not become a caller's local variable.
			if (callerBinding) return;
			if (name !== 'undefined' && name !== 'NaN' && name !== 'Infinity') changing.push(name);
			continue;
		}
		if (!isConstant(binding) || reassignedImport(binding)) changing.push(name);
		if (sameBinding(callerBinding, binding)) continue;
		if (!callerFile || !binding.scope.path.isProgram()) return;
		// Imported bindings cannot represent writes to a callee module's local variable.
		if (binding.constantViolations.some((path) => containsScope(path.scope, fn.path.scope)))
			return;
		const local = call.scope.generateUidIdentifier(name);
		let specifier: t.ImportSpecifier | t.ImportDefaultSpecifier | t.ImportNamespaceSpecifier;
		let source: string;
		let template: t.ImportDeclaration | undefined;
		if (
			binding.path.isImportSpecifier() ||
			binding.path.isImportDefaultSpecifier() ||
			binding.path.isImportNamespaceSpecifier()
		) {
			const declaration = binding.path.parentPath;
			if (!declaration.isImportDeclaration()) return;
			specifier = t.cloneNode(binding.path.node, true);
			specifier.local = local;
			const importer = declaration.node.loc?.filename;
			const resolved = importer && resolveSource(declaration.node.source.value, importer);
			if (!resolved && declaration.node.source.value.startsWith('.')) return;
			// Identical package specifiers can resolve to different installed versions.
			if (
				!resolved &&
				(!importer ||
					!sameExternalSource(declaration.node.source.value, importer, callerFile))
			)
				return;
			source = resolved
				? createRelativePath(callerFile, resolved)
				: declaration.node.source.value;
			template = declaration.node;
		} else {
			const exported = exportedBindingName(binding);
			const filename = binding.path.node.loc?.filename;
			if (!exported || !filename) return;
			specifier =
				exported === 'default'
					? t.importDefaultSpecifier(local)
					: t.importSpecifier(
							local,
							t.isValidIdentifier(exported)
								? t.identifier(exported)
								: t.stringLiteral(exported)
						);
			source = createRelativePath(callerFile, filename);
		}
		const declaration = template
			? t.cloneNode(template, true)
			: t.importDeclaration([], t.stringLiteral(source));
		declaration.specifiers = [specifier];
		declaration.source = t.stringLiteral(source);
		imports.push(declaration);
		names.set(name, local.name);
	}
	// Outer variables the body reads that can change value, by their name in the caller.
	const mutable = new Set(changing.map((name) => names.get(name) ?? name));
	return { names, imports, mutable };
}

/** Whether a call can take the function's body at all, before any of the body is cloned. */
export function expandable(call: NodePath<t.CallExpression>, fn: InlinableFunction) {
	return (
		call.node.arguments.every((argument) => t.isExpression(argument)) &&
		Boolean(dependencyPlan(call, fn))
	);
}

export interface PreparedFunction {
	functionPath: NodePath<t.FunctionExpression>;
	imports: t.ImportDeclaration[];
	/** Names whose value can change while the body runs. */
	mutable: Set<string>;
}

/** Clone a complete function scope so Babel can rename bindings, including destructured locals. */
export function prepareInlineFunction(
	call: NodePath<t.CallExpression>,
	fn: InlinableFunction,
	newLabel: (name: string) => t.Identifier
): PreparedFunction | undefined {
	if (call.node.arguments.some((argument) => !t.isExpression(argument))) return;
	const dependencies = dependencyPlan(call, fn);
	if (!dependencies) return;
	const expression = t.functionExpression(
		null,
		fn.func.params.map((param) => t.cloneNode(param, true)),
		t.cloneNode(getFunctionBody(fn.func), true)
	);
	const ast = t.file(t.program([t.expressionStatement(expression)]));
	let functionPath!: NodePath<t.FunctionExpression>;
	traverse(ast, {
		FunctionExpression(path) {
			if (path.node === expression) {
				functionPath = path;
				path.stop();
			}
		},
	});

	const scopes = new Set<Scope>([functionPath.scope]);
	functionPath.traverse({
		Scopable(path) {
			scopes.add(path.scope);
		},
	});
	for (const scope of scopes) {
		for (const name of Object.keys(scope.bindings))
			scope.rename(name, call.scope.generateUidIdentifier(name).name);
	}
	functionPath.traverse({
		'TSTypeAnnotation|TSTypeParameterInstantiation|TSTypeParameterDeclaration|TSTypeAliasDeclaration|TSInterfaceDeclaration|TSDeclareFunction'(
			path
		) {
			path.remove();
		},
		'TSAsExpression|TSTypeAssertion|TSNonNullExpression|TSSatisfiesExpression|TSInstantiationExpression'(
			path
		) {
			path.replaceWith((path.node as t.TSAsExpression).expression);
		},
		Identifier(path) {
			path.node.optional = false;
			if (!runtimeIdentifier(path) || path.scope.getBinding(path.node.name)) return;
			const replacement = dependencies.names.get(path.node.name);
			if (replacement) path.replaceWith(t.identifier(replacement));
		},
		LabeledStatement(path) {
			const oldName = path.node.label.name;
			const label = newLabel(oldName);
			path.node.label = label;
			path.get('body').traverse({
				Function(path) {
					path.skip();
				},
				'BreakStatement|ContinueStatement'(path) {
					const node = path.node as t.BreakStatement | t.ContinueStatement;
					if (node.label?.name === oldName) node.label = t.cloneNode(label);
				},
			});
		},
	});
	// Unwrapping TypeScript nodes can detach the reference paths collected during
	// renaming. Substitution must use references in the final runtime tree.
	functionPath.scope.crawl();
	return { functionPath, imports: dependencies.imports, mutable: dependencies.mutable };
}

/** A value-stable argument can be substituted without repeating effects or changing a snapshot. */
export function stableArgument(
	node: t.Expression,
	call: NodePath<t.CallExpression>,
	initializedSnapshots?: WeakSet<t.Identifier>,
	loweredParameters?: WeakSet<t.Identifier>,
	settled?: WeakSet<t.Identifier>
): boolean {
	if (
		t.isNumericLiteral(node) ||
		t.isStringLiteral(node) ||
		t.isBooleanLiteral(node) ||
		t.isNullLiteral(node) ||
		t.isBigIntLiteral(node)
	)
		return true;
	if (!t.isIdentifier(node)) return false;
	const binding = call.scope.getBinding(node.name);
	const owner = call.getFunctionParent();
	if (!binding || !owner || binding.scope.getFunctionParent() !== owner.scope) return false;
	// A lowered parameter is assigned once, ahead of every use inside its expression.
	const lowered =
		loweredParameters?.has(binding.identifier) && binding.constantViolations.length <= 1;
	// A settled variable is written only by the statements that produce it, ahead of every read.
	const written = settled?.has(binding.identifier);
	if (!binding.constant && !lowered && !written) return false;
	// A call inside a parameter initializer can precede initialization of later parameters.
	if (!call.findParent((path) => path === owner.get('body'))) return false;
	// Invocation snapshots are initialized before entering their cloned body,
	// including nested inline sites whose generated declarations have no source loc.
	if (lowered || written || initializedSnapshots?.has(binding.identifier)) return true;
	if (binding.kind === 'param') return true;
	return (
		binding.kind === 'const' &&
		Boolean(
			binding.path.node.loc &&
			call.node.loc &&
			(binding.path.node.loc.end.line < call.node.loc.start.line ||
				(binding.path.node.loc.end.line === call.node.loc.start.line &&
					binding.path.node.loc.end.column < call.node.loc.start.column))
		)
	);
}

/** A single-use parameter can consume an effectful input at the start of the return expression. */
export function leadingSingleUse(expression: t.Node | null | undefined, binding: Binding): boolean {
	if (binding.referencePaths.length !== 1) return false;
	const reference = binding.referencePaths[0].node;
	let first = expression;
	while (first) {
		if (first === reference) return true;
		if (t.isSequenceExpression(first)) first = first.expressions[0];
		else if (t.isUnaryExpression(first)) first = first.argument;
		else if (t.isMemberExpression(first) || t.isOptionalMemberExpression(first))
			first = first.object;
		else if (t.isBinaryExpression(first) || t.isLogicalExpression(first)) first = first.left;
		else if (t.isConditionalExpression(first)) first = first.test;
		else if (t.isCallExpression(first) || t.isOptionalCallExpression(first)) first = first.callee;
		else return false;
	}
	return false;
}

/** Turn function-scoped vars into per-invocation block bindings, retaining var hoisting. */
export function localizeVars(functionPath: NodePath<t.FunctionExpression>): t.Statement[] {
	const params = new Set(
		functionPath.node.params.filter(t.isIdentifier).map((param) => param.name)
	);
	const names = Object.values(functionPath.scope.bindings)
		.filter((binding) => binding.kind === 'var' && !params.has(binding.identifier.name))
		.map((binding) => t.cloneNode(binding.identifier));
	functionPath.traverse({
		Function(path) {
			path.skip();
		},
		VariableDeclaration(path) {
			if (path.node.kind !== 'var') return;
			const expressions = path.node.declarations
				.filter((declaration) => declaration.init)
				.map((declaration) =>
					t.assignmentExpression('=', declaration.id as t.LVal, declaration.init!)
				);
			if (path.parentPath.isForInStatement() || path.parentPath.isForOfStatement()) {
				path.replaceWith(path.node.declarations[0].id);
			} else if (path.parentPath.isForStatement()) {
				if (!expressions.length) path.remove();
				else
					path.replaceWith(
						expressions.length === 1 ? expressions[0] : t.sequenceExpression(expressions)
					);
			} else if (!expressions.length) path.remove();
			else
				path.replaceWithMultiple(
					expressions.map((expression) => t.expressionStatement(expression))
				);
		},
	});
	return names.length
		? [
				t.variableDeclaration(
					'let',
					names.map((name) => t.variableDeclarator(name))
				),
			]
		: [];
}
