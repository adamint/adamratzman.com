import { Button, Center, Heading, Stack, Text } from '@chakra-ui/react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { PageTitle } from '../../../components/meta/PageTitle';
import { confirmSpotifyVisitor, safeSpotifyContinuePath } from '../../../api/spotifyVisitorGate';

function SpotifyContinueRoute() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const to = safeSpotifyContinuePath(searchParams.get('to'));

  return <>
    <PageTitle title="Spotify explorer" />
    <Center py={15}>
      <Stack spacing={4} maxW="32rem" textAlign="center">
        <Heading as="h1" size="lg">Spotify explorer</Heading>
        <Text>This page loads its data from Spotify. Continue to view it.</Text>
        <Button
          colorScheme="green"
          alignSelf="center"
          onClick={() => {
            confirmSpotifyVisitor();
            void navigate(to, { replace: true });
          }}
        >
          Continue
        </Button>
      </Stack>
    </Center>
  </>;
}

export default SpotifyContinueRoute;
