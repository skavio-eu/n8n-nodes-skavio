import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class SkavioApi implements ICredentialType {
	name = 'skavioApi';

	displayName = 'Skavio API';

	icon: Icon = { light: 'file:../nodes/Skavio/skavio.svg', dark: 'file:../nodes/Skavio/skavio.svg' };

	documentationUrl = 'https://github.com/skavio-eu/n8n-nodes-skavio?tab=readme-ov-file#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'Create a key in the Skavio API portal: https://getskavio.com/developers/portal/?utm_source=n8n&utm_medium=community_node',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://getskavio.com',
			description: 'Leave the default unless Skavio support gives you another address',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.replace(/\\/+$/, "")}}',
			url: '/v1/wallet',
			headers: { 'User-Agent': 'skavio-n8n-node/0.1.0' },
		},
	};
}
