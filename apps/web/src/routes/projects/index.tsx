import { Box, Heading, Text } from '@chakra-ui/react';
import { ChakraRouterLink } from '../../components/utils/ChakraRouterLink';
import { ProjectPage } from '../../components/projects/ProjectPage';
import React from 'react';
import { PageTitle } from '../../components/meta/PageTitle';

function ProjectsHomeRoute() {
  return <ProjectPage projectTitle='Projects'
                      descriptionOverride="An incomplete list of online projects and utilities I've created.">
    <PageTitle title="My Projects" />

    <ProjectCategory title='school'>
      <Project title='Academic record'
               link='/academics'
               description='View my BS, MS, and MBA degree class records.' />
    </ProjectCategory>

    <ProjectCategory title='spotify'>
      <Project title='Spotify Web API - Kotlin'
               link='https://github.com/adamint/spotify-web-api-kotlin'
               description='My Kotlin library for the Spotify Web, Web Playback, and auth APIs' />
    </ProjectCategory>

    <ProjectCategory title='utilities'>
      <Project title='Base Converter'
               link='/projects/conversion/base-converter'
               description='Easily convert between different base systems' />

      <Project title='Character counter'
               link='/projects/character-counter'
               description='Small project with a character and word counter' />

      <Project title='Arbitrary Precision Calculator'
               link='/projects/calculator'
               description={<span>For when you need <b>really</b> big numbers</span>} />
    </ProjectCategory>
  </ProjectPage>;
}

type ProjectCategoryProps = {
  title: string;
  children: React.ReactNode
}

function ProjectCategory({ title, children }: ProjectCategoryProps) {
  return <Box mb={5}>
    <Heading as='h2' size='xl' variant='semiLight' mb={2}>{title}</Heading>
    {children}
  </Box>;
}

type ProjectProps = {
  title: string | React.ReactElement;
  link: string;
  description: string | React.ReactElement
}

function Project({ title, link, description }: ProjectProps) {
  return <Box mb={2}>
    <Text fontSize='xl'><ChakraRouterLink href={link}>{title}</ChakraRouterLink></Text>
    <Text fontSize='md'>{description}</Text>
  </Box>;
}

export default ProjectsHomeRoute;